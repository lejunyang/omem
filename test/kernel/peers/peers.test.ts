import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { boot } from "../../../src/main.ts";
import { readyHome, sqliteOnly } from "../../helpers.ts";
import { addPeer, decodeInvite, findPeer, invite, localUrls, openPeerUi, peerJson, setPeerUrl } from "../../../src/kernel/peers/peers.ts";
import { cleanupFetched, fetchPeer, mergeLibrary } from "../../../src/kernel/peers/pull.ts";
import { remember, listMemories } from "../../../src/context/memory/store.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { all, openDb } from "../../../src/core/db.ts";
import { createApiToken, createUser } from "../../../src/core/users.ts";

const servers: { close(): Promise<unknown>; server: { closeAllConnections?(): void } }[] = [];
// Several whole servers that keep connections open to one another (calls back, streams): a close waits for
// every connection to end, and on a busy runner one that the other side still held never did. The nodes are
// all going away, so their connections are dropped while the closes run.
afterAll(async () => {
  const closing = Promise.all(servers.map(s => s.close()));
  const drop = setInterval(() => { for (const s of servers) s.server.closeAllConnections?.(); }, 200);
  try { await closing; } finally { clearInterval(drop); }
}, 60_000);

async function node(id: string) {
  const home = mkdtempSync(join(tmpdir(), `omem-peer-${id}-`));
  const b = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  b.app.config.node = { id };
  // A token makes the API refuse anyone without one, like a server listening on the LAN.
  b.app.config.token = `owner-${id}`;
  servers.push(b.server);
  return b.app;
}

describe("peers", () => {
  it("pairs with one code, runs checks, forwards through a middle node, and pulls a snapshot over HTTP", async () => {
    const server = await node("server");
    const relay = await node("relay");
    const laptop = await node("laptop");
    await remember(server, { spaceId: "personal", kind: "fact", content: "服务器上的一条记忆。", createdBy: "user" });
    writeFileSync(join(server.filesDir, "abcdef0123456789.png"), "embedded media");
    writeFileSync(join(laptop.filesDir, "abcdef0123456789.png"), "embedded media");
    writeFileSync(join(server.filesDir, "fedcba9876543210.pdf"), "remote original");

    // relay can reach server; laptop can only reach relay.
    await addPeer(relay, (await invite(server, { userId: "owner", url: server.baseUrl! })).code);
    await addPeer(laptop, (await invite(relay, { userId: "owner", url: relay.baseUrl! })).code);
    await addPeer(laptop, (await invite(server, { userId: "owner", url: "http://unreachable.invalid" })).code, { via: "relay" });

    // The address in use stops answering: the other known addresses are tried and the
    // working one is remembered, without pairing again.
    setPeerUrl(laptop, "relay", "http://127.0.0.1:1");
    expect(findPeer(laptop, "relay")!.urls).toEqual(["http://127.0.0.1:1", relay.baseUrl]);
    await peerJson(laptop, "relay", "/api/diag");
    expect(findPeer(laptop, "relay")!.url).toBe(relay.baseUrl);

    const d = await peerJson<{ node: string; counts: { memories: number } }>(laptop, "server", "/api/diag");
    expect(d).toMatchObject({ node: "server", counts: { memories: 1 } });

    const q = await peerJson<{ node: string; result: { n: number }[] }>(laptop, "server", "/api/peer/exec", { command: "sql", args: { query: "select count(*) n from memories" } });
    expect(q.result[0].n).toBe(1);
    await expect(peerJson(laptop, "server", "/api/peer/exec", { command: "sql", args: { query: "delete from memories" } })).rejects.toThrow(/只允许/);
    await expect(peerJson(laptop, "server", "/api/peer/exec", { command: "rm", args: {} })).rejects.toThrow(/没有命令/);

    // An archive whose first file name reads as the start of a zlib stream ("80…") comes through both
    // devices as it is: the response compression took it for compressed already and sent it on under a
    // header that said gzip, which nothing could read.
    writeFileSync(join(server.filesDir, "80a1b2c3d4e5f607.webp"), "RIFF".repeat(600));
    const { peerFetch } = await import("../../../src/kernel/peers/peers.ts");
    const archive = await peerFetch(laptop, "server", "/api/peer/files", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ names: ["80a1b2c3d4e5f607.webp"] }) });
    expect(archive.status).toBe(200);
    expect(Buffer.from(await archive.arrayBuffer()).subarray(0, 21).toString()).toBe("80a1b2c3d4e5f607.webp");
    rmSync(join(server.filesDir, "80a1b2c3d4e5f607.webp"));

    // The peer's web UI through the middle node, served locally without a token.
    const ui = await openPeerUi(laptop, "server");
    const diag = (await (await fetch(`${ui.url}/api/diag`)).json()) as { node: string };
    expect(diag.node).toBe("server");
    const page = await fetch(`${ui.url}/`);
    expect([200, 404]).toContain(page.status); // 404 only when the web build is missing
    await ui.close();

    // Without the paired token the server refuses.
    const anon = await fetch(`${server.baseUrl}/api/diag`);
    expect(anon.status).toBe(401);
    const member = await createUser(server, { id: "demo-member", name: "示例成员" });
    const memberToken = await createApiToken(server, member.id);
    const snapshotDenied = await fetch(`${server.baseUrl}/api/peer/snapshot`, { headers: { authorization: `Bearer ${memberToken}` } });
    expect(snapshotDenied.status).toBe(403);

    if (sqliteOnly("设备间拉取按 SQLite 文件打包、合并")) return;
    const fetched = await fetchPeer(laptop, "server");
    try {
      await mergeLibrary(laptop, fetched);
    } finally {
      cleanupFetched(fetched);
    }
    expect((await listMemories(laptop, { status: "active" })).map((m) => m.content)).toContain("服务器上的一条记忆。");
    expect(readFileSync(join(laptop.filesDir, "fedcba9876543210.pdf"), "utf8")).toBe("remote original");
    expect(readFileSync(join(laptop.filesDir, "abcdef0123456789.png"), "utf8")).toBe("embedded media");

    // A chosen part only, through the middle node: no library, no search index, and only the
    // attachments this machine lacks.
    await upsertSource(server, { spaceId: "personal", kind: "doc", uri: "差旅.md", title: "《差旅报销制度》", text: "出差住宿按城市分档报销。" });
    writeFileSync(join(server.filesDir, "0123456789abcdef.jpg"), "new photo");
    const logs: string[] = [];
    const some = await fetchPeer(laptop, "server", { selection: { parts: ["files"], strip: true }, haveFile: (n) => existsSync(join(laptop.filesDir, n)), log: (s) => logs.push(s) });
    try {
      expect(some.fetchedFiles).toEqual(["0123456789abcdef.jpg"]);
      expect(some.reused?.sort()).toEqual(["abcdef0123456789.png", "fedcba9876543210.pdf"]);
      expect(existsSync(some.libraryDir)).toBe(false);
      const snap = openDb(join(some.dbDir, "omem.db"));
      try {
        expect(await all(snap, "select count(*) n from chunks")).toEqual([{ n: 0 }]);
        expect(await all(snap, "select count(*) n from sources where title = '《差旅报销制度》'")).toEqual([{ n: 1 }]);
      } finally { snap.close(); }
      await mergeLibrary(laptop, some);
    } finally {
      cleanupFetched(some);
    }
    expect(logs.join(" ")).toMatch(/本机缺 1 个/);
    expect(readFileSync(join(laptop.filesDir, "0123456789abcdef.jpg"), "utf8")).toBe("new photo");
    // The merge rebuilt the index from the source.
    expect((await all<{ n: number }>(laptop.db, "select count(*) n from chunks c join sources s on s.id = c.source_id where s.title = '《差旅报销制度》'"))[0].n).toBeGreaterThan(0);
  }, 60000);
});

describe("uploads through a middle node", () => {
  it("passes a multipart form on byte for byte, and JSON as before", async () => {
    const server = await node("upserver");
    const relay = await node("uprelay");
    const laptop = await node("uplaptop");
    await addPeer(relay, (await invite(server, { userId: "owner", url: server.baseUrl! })).code);
    await addPeer(laptop, (await invite(relay, { userId: "owner", url: relay.baseUrl! })).code);
    await addPeer(laptop, (await invite(server, { userId: "owner", url: "http://unreachable.invalid" })).code, { via: "uprelay" });
    const { peerFetch } = await import("../../../src/kernel/peers/peers.ts");

    // Every byte value, and a file name that is not ASCII: the middle node sent "{}" as JSON instead
    // ("the request is not multipart").
    const bytes = Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 7) % 256));
    const form = () => {
      const f = new FormData();
      f.append("file", new Blob([bytes], { type: "application/pdf" }), "差旅单.pdf");
      return f;
    };
    type Saved = { files: { name: string; filename: string; size: number }[] };
    const direct = await peerFetch(laptop, "upserver", "/api/ask/attachments", { method: "POST", body: form() });
    expect(direct.status).toBe(200);
    const saved = ((await direct.json()) as Saved).files;
    expect(saved).toMatchObject([{ filename: "差旅单.pdf", size: bytes.length }]);
    expect(readFileSync(join(server.filesDir, saved[0].name)).equals(bytes)).toBe(true);

    // The same through `omem peer open` (one more hop: the local page server in front).
    const ui = await openPeerUi(laptop, "upserver");
    try {
      const up = await fetch(`${ui.url}/api/ask/attachments`, { method: "POST", body: form() });
      expect(up.status).toBe(200);
      expect(((await up.json()) as Saved).files).toEqual(saved);

      // JSON is still parsed and sent on as JSON, and a body-less POST still arrives as "{}".
      const q = await fetch(`${ui.url}/api/peer/exec`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ command: "sql", args: { query: "select 41 + 1 n" } }) });
      expect(q.status).toBe(200);
      expect(((await q.json()) as { result: { n: number }[] }).result).toEqual([{ n: 42 }]);
      const empty = await peerFetch(laptop, "upserver", "/api/peer/exec", { method: "POST" });
      expect(empty.status).toBe(400);
      expect(((await empty.json()) as { error: string }).error).not.toMatch(/JSON|content-type/i);
    } finally {
      await ui.close();
    }
  }, 60000);
});

describe("api auth without a configured token", () => {
  it("trusts only this machine", async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-auth-"));
    const b = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    servers.push(b.server);
    const s = b.server as unknown as { inject(o: object): Promise<{ statusCode: number }> };
    expect((await s.inject({ method: "GET", url: "/api/me", remoteAddress: "127.0.0.1" })).statusCode).toBe(200);
    expect((await s.inject({ method: "GET", url: "/api/me", remoteAddress: "192.168.1.20" })).statusCode).toBe(401);
  });
});

describe("invite addresses", () => {
  it("encrypts pairing and calls, checks identity on reconnection, and only advertises reachable addresses", async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-inv-"));
    const b = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    servers.push(b.server);
    b.app.config.node.id = "example";
    const { exercisePairing } = await import("./secure/paired.ts");
    await exercisePairing(b.app);
    b.app.config.host = "127.0.0.1";
    expect(localUrls(b.app)).toEqual([]);
    b.app.config.host = "0.0.0.0";
    b.app.config.port = 4999;
    const urls = decodeInvite((await invite(b.app, { userId: "owner" })).code).urls;
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u) => u.endsWith(":4999"))).toBe(true);
  });
});

describe("listen address", () => {
  it("treats the old written-out default as unset and keeps an explicit localhost", async () => {
    const { loadConfig } = await import("../../../src/core/config.ts");
    const { writeFileSync } = await import("node:fs");
    const home = mkdtempSync(join(tmpdir(), "omem-host-"));
    expect(loadConfig(home).host).toBe("0.0.0.0");
    writeFileSync(join(home, "config.json"), JSON.stringify({ host: "127.0.0.1" }));
    expect(loadConfig(home).host).toBe("0.0.0.0");
    writeFileSync(join(home, "config.json"), JSON.stringify({ host: "localhost" }));
    expect(loadConfig(home).host).toBe("localhost");
  });
});
