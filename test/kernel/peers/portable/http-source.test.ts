import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, request } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { importText } from "../../../../src/context/sources/import.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, exec, openSqliteFile, run } from "../../../../src/core/db.ts";
import { createApiToken, createUser, revokeTokenValue } from "../../../../src/core/users.ts";
import { ensureSelfSigned } from "../../../../src/kernel/http/secure.ts";
import { invite, savePeers, type Peer } from "../../../../src/kernel/peers/peers.ts";
import { PREPARE_PATH, DATABASE_PATH, offerSchema } from "../../../../src/kernel/peers/portable/http-protocol.ts";
import { fetchPairedPortableSqlite } from "../../../../src/kernel/peers/portable/http-client.ts";
import { cleanupFetched, mergeLibrary } from "../../../../src/kernel/peers/pull.ts";
import * as transfer from "../../../../src/kernel/peers/pull-transfer.ts";
import { testApp, sqliteOnly } from "../../../helpers.ts";

const unavailable = sqliteOnly("便携快照是 SQLite 文件") || !!spawnSync("openssl", ["version"]).error
  || typeof setDefaultCACertificates !== "function";

describe.skipIf(unavailable)("strict peer portable v2 over a real paired TLS connection", () => {
  let source: App, puller: App, server: Awaited<ReturnType<typeof startServer>>, wire: ReturnType<typeof createServer>;
  let origin: string, direct: Peer, trusted: string[];
  const seen: string[] = [];
  const scope = { parts: [], strip: true, since: null, dryRun: true };
  const hello = { version: 2, node: "fixture-source", nonce: "41".repeat(24), scope };
  let observe: ((req: IncomingMessage, res: ServerResponse) => boolean) | undefined;

  beforeAll(async () => {
    source = testApp();
    puller = testApp();
    source.config.node.id = "fixture-source";
    puller.config.node.id = "fixture-puller";
    importText(source, "personal", { title: "项目 A 交付说明", text: "这是验收夹具。", kind: "doc" });
    exec(source.db, "create table personal_rule_drafts (id text)");
    run(source.db, "insert into personal_rule_drafts values(?)", "synthetic-local-control");
    server = await startServer(source, { host: "127.0.0.1", port: 0, quiet: true });
    const { cert, key } = ensureSelfSigned(source.home, ["127.0.0.1"]);
    trusted = getCACertificates();
    // Only this worker trusts the disposable certificate. The real client verifies the hostname
    // and certificate normally; the test does not disable verification or replace its transport.
    setDefaultCACertificates([...trusted, readFileSync(cert)]);
    wire = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
      seen.push(`${req.method} ${req.url}`);
      if (!observe?.(req, res)) server.server.emit("request", req, res);
    });
    wire.listen(0, "127.0.0.1");
    await once(wire, "listening");
    origin = `https://127.0.0.1:${(wire.address() as AddressInfo).port}`;
    direct = pair("requester");
  });

  afterAll(async () => {
    if (trusted) setDefaultCACertificates(trusted);
    if (wire) { wire.closeAllConnections(); await new Promise<void>(ok => wire.close(() => ok())); }
    if (server) await server.close();
    for (const fixture of [source, puller]) if (fixture) { fixture.db.close(); rmSync(fixture.home, { recursive: true, force: true }); }
  });

  beforeEach(() => {
    seen.length = 0;
    observe = undefined;
    savePeers(puller, [direct]);
  });
  afterEach(() => vi.restoreAllMocks());

  function pair(label: string): Peer {
    const offered = invite(source, { userId: "owner", label, url: origin });
    const data = JSON.parse(Buffer.from(offered.code.split(".")[1], "base64url").toString());
    return { id: offered.id, url: origin, urls: [origin], token: data.token, addedAt: new Date().toISOString() };
  }

  function raw(path: string, body: object, token = direct.token, extra: Record<string, string> = {}) {
    const bytes = Buffer.from(JSON.stringify(body));
    return new Promise<{ status: number; body: Buffer }>((ok, fail) => {
      const req = request(origin + path, { method: "POST", agent: false, rejectUnauthorized: true, headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": String(bytes.length), ...extra,
      } }, res => {
        const received: Buffer[] = [];
        res.on("data", bytes => received.push(bytes));
        res.once("end", () => ok({ status: res.statusCode!, body: Buffer.concat(received) }));
        res.once("error", fail);
      });
      req.once("error", fail);
      req.end(bytes);
    });
  }
  const fetchDb = (signal?: AbortSignal) => fetchPairedPortableSqlite(puller, "fixture-source", {
    selection: { parts: [], strip: true }, dryRun: true, signal,
  });

  it("normal pair exchanges and merges only the verified database, excluding local controls", async () => {
    const built = vi.spyOn(transfer, "buildSnapshot");
    const result = await fetchPairedPortableSqlite(puller, "fixture-source", { selection: { parts: [], strip: true } });
    try {
      expect(seen).toEqual([`POST ${PREPARE_PATH}`, `POST ${DATABASE_PATH}`]);
      expect(built).toHaveBeenCalledTimes(1);
      const db = openSqliteFile(join(result.dbDir, "omem.db"), { readOnly: true });
      try {
        expect(all(db, "select title from sources where kind = 'doc'")).toEqual([{ title: "项目 A 交付说明" }]);
        expect(all(db, "select name from sqlite_schema where name = 'personal_rule_drafts'")).toEqual([]);
      } finally { db.close(); }
      expect(readFileSync(join(result.dbDir, "omem.db")).includes(Buffer.from("synthetic-local-control"))).toBe(false);
      expect(JSON.parse(readFileSync(join(result.dbDir, "pull-manifest.json"), "utf8"))).toMatchObject({
        version: 2, home: "", repositories: [], portableV2: { scope: { ...scope, dryRun: false } },
      });
      mergeLibrary(puller, result);
      expect(all(puller.db, "select title from sources where kind = 'doc'")).toEqual([{ title: "项目 A 交付说明" }]);
      expect(all(puller.db, "select name from sqlite_schema where name = 'personal_rule_drafts'")).toEqual([]);
    } finally { cleanupFetched(result); }
  });

  it("negotiates without building and consumes the same authorized offer exactly once", async () => {
    const built = vi.spyOn(transfer, "buildSnapshot");
    const preparation = await raw(PREPARE_PATH, hello);
    const offer = offerSchema.parse(JSON.parse(preparation.body.toString()));
    expect(preparation.status).toBe(200);
    expect(built).not.toHaveBeenCalled();
    const exchange = { nonce: offer.nonce, offer: offer.offer };
    const another = pair("another-requester");
    expect((await raw(DATABASE_PATH, exchange, another.token)).status).toBe(409);
    expect(built).not.toHaveBeenCalled();
    expect((await raw(DATABASE_PATH, exchange)).status).toBe(200);
    expect((await raw(DATABASE_PATH, exchange)).status).toBe(409);
    expect(built).toHaveBeenCalledTimes(1);
  });

  it("does not negotiate without direct TLS and a current owner pairing", async () => {
    const built = vi.spyOn(transfer, "buildSnapshot");
    const member = createUser(source, { id: "fixture-member", name: "演示成员" });
    for (const token of [createApiToken(source, member.id), createApiToken(source, "owner"), "bad-token"])
      expect((await raw(PREPARE_PATH, hello, token)).status).toBeGreaterThanOrEqual(400);
    expect((await raw(PREPARE_PATH, hello, direct.token, { "x-omem-hops": "1" })).status).toBe(403);
    source.config.members.ownerSeesPersonal = false;
    try { expect((await raw(PREPARE_PATH, hello)).status).toBe(403); }
    finally { source.config.members.ownerSeesPersonal = true; }

    const plain = await fetch(source.baseUrl + PREPARE_PATH, { method: "POST", headers: {
      authorization: `Bearer ${direct.token}`, "content-type": "application/json",
    }, body: JSON.stringify(hello) });
    expect(plain.status).toBe(403);
    await plain.body?.cancel();
    seen.length = 0;
    for (const p of [{ ...direct, url: source.baseUrl! }, { ...direct, via: "another-node" }]) {
      savePeers(puller, [p]);
      await expect(fetchDb()).rejects.toMatchObject({ reason: "unverified-source" });
    }
    expect(seen).toEqual([]);
    expect(built).not.toHaveBeenCalled();
  });

  it("refuses an unsupported version or a stale preparation before taking any package", async () => {
    const built = vi.spyOn(transfer, "buildSnapshot");
    observe = (_req, res) => { res.writeHead(404).end(); return true; };
    await expect(fetchDb()).rejects.toMatchObject({ reason: "old-version" });
    expect(seen).toEqual([`POST ${PREPARE_PATH}`]);
    seen.length = 0;
    observe = (_req, res) => {
      res.setHeader("content-type", "application/json").end(JSON.stringify({ ...hello, offer: "39".repeat(24) }));
      return true;
    };
    await expect(fetchDb()).rejects.toMatchObject({ reason: "unverified-source" });
    expect(seen).toEqual([`POST ${PREPARE_PATH}`]);
    expect(built).not.toHaveBeenCalled();
  });

  it("does not send pairing credentials over an untrusted TLS connection or try another origin", async () => {
    const activeTrust = getCACertificates();
    setDefaultCACertificates(trusted);
    try {
      await expect(fetchDb()).rejects.toMatchObject({ reason: "unverified-source" });
      expect(seen).toEqual([]);
    } finally { setDefaultCACertificates(activeTrust); }
  });

  it("keeps the exact database-only incremental selection and rejects an invalid or broader one", async () => {
    const built = vi.spyOn(transfer, "buildSnapshot");
    const from = "2025-01-01T00:00:00.000Z";
    for (const selection of [{ parts: ["library" as const], strip: true }, { parts: [], strip: false, since: from }])
      await expect(fetchPairedPortableSqlite(puller, "fixture-source", { selection })).rejects.toMatchObject({ reason: "different-scope" });
    expect(seen).toEqual([]);
    expect(built).not.toHaveBeenCalled();

    const result = await fetchPairedPortableSqlite(puller, "fixture-source", {
      selection: { parts: [], strip: true, since: "2025-01-01T08:00:00+08:00" }, dryRun: true,
    });
    try {
      expect(built.mock.calls[0][1]).toMatchObject({ parts: [], since: from, strip: true, dryRun: true });
      expect(JSON.parse(readFileSync(join(result.dbDir, "pull-manifest.json"), "utf8"))).toMatchObject({
        since: from, portableV2: { scope: { parts: [], since: from, strip: true, dryRun: true } },
      });
    } finally { cleanupFetched(result); }
  });

  it("does not send a request after its local pairing changes during preparation", async () => {
    observe = () => { savePeers(puller, []); return false; };
    await expect(fetchDb()).rejects.toMatchObject({ reason: "unverified-source" });
    expect(seen).toEqual([`POST ${PREPARE_PATH}`]);
  });

  it("rechecks authorization after a real build and sends no database once revoked", async () => {
    const revoked = pair("revoked-before-serve");
    savePeers(puller, [revoked]);
    const build = transfer.buildSnapshot;
    const built = vi.spyOn(transfer, "buildSnapshot").mockImplementationOnce(async (...args) => {
      const snapshot = await build(...args);
      revokeTokenValue(source, revoked.token);
      return snapshot;
    });
    await expect(fetchDb()).rejects.toMatchObject({ reason: "unverified-source" });
    expect(seen).toEqual([`POST ${PREPARE_PATH}`, `POST ${DATABASE_PATH}`]);
    expect(built).toHaveBeenCalledTimes(1);
  });

  it("aborts a pending local HTTPS producer without attempting any alternate transport", async () => {
    const fixture = new EventEmitter();
    const building = once(fixture, "building"), stopped = once(fixture, "stopped");
    vi.spyOn(transfer, "buildSnapshot").mockImplementationOnce((_app, _selection, _dir, signal) => {
      fixture.emit("building");
      return new Promise((_, reject) => signal!.addEventListener("abort", () => {
        fixture.emit("stopped");
        reject(signal!.reason);
      }, { once: true }));
    });
    const cancel = new AbortController();
    const rejected = expect(fetchDb(cancel.signal)).rejects.toMatchObject({ name: "AbortError" });
    await building;
    cancel.abort();
    await rejected;
    await stopped;
    expect(seen).toEqual([`POST ${PREPARE_PATH}`, `POST ${DATABASE_PATH}`]);
  });

  it("checks response digest against the complete staged bytes, not the manifest alone", async () => {
    const build = transfer.buildSnapshot;
    vi.spyOn(transfer, "buildSnapshot").mockImplementationOnce(async (...args) => {
      const snapshot = await build(...args);
      const file = join(snapshot.dir, "pull-manifest.json");
      const manifest = JSON.parse(readFileSync(file, "utf8"));
      // A fixture simulates a transport's cached metadata getting the same length of different
      // bytes. The real clean SQLite and sender/receiver protocol otherwise remain unchanged.
      const fake = createHash("sha256").update("fixture checksum mismatch").digest("hex");
      manifest.portableV2.sha256 = fake;
      writeFileSync(file, JSON.stringify(manifest));
      return snapshot;
    });
    await expect(fetchDb()).rejects.toThrow("不符合已核实的范围或内容");
    expect(seen).toEqual([`POST ${PREPARE_PATH}`, `POST ${DATABASE_PATH}`]);
  });
});
