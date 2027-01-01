import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ask } from "../../../src/kernel/agent/jobs.ts";
import { waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { saveConfig } from "../../../src/core/config.ts";
import { addPeer, findPeer, invite, peerJson } from "../../../src/kernel/peers/peers.ts";
import { attachPeerBack, backState, openBack, setServeBack } from "../../../src/kernel/peers/peer-back.ts";
import { userForToken } from "../../../src/core/users.ts";
import { boot } from "../../../src/main.ts";
import { cleanupFetched, fetchPeer } from "../../../src/kernel/peers/pull.ts";
import { readyHome, sqliteOnly, testApp } from "../../helpers.ts";

const servers: { close(): Promise<unknown> }[] = [];
afterAll(async () => {
  for (const s of servers.reverse()) await s.close();
}, 60_000);

async function node(id: string, config: object = {}) {
  const home = mkdtempSync(join(tmpdir(), `omem-peerback-${id}-`));
  writeFileSync(join(home, "config.json"), JSON.stringify(config));
  const b = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  b.app.config.node.id = id;
  b.app.config.token = `owner-${id}`;
  servers.push(b.server);
  return { app: b.app, home };
}

async function until(what: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error("等不到");
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("calling back a device that dials out", () => {
  it("handles a disconnected peer while closing a refused stream", async () => {
    const app = await testApp(), server = createServer();
    app.config.token = "test-local";
    attachPeerBack(app, server);
    const socket = new PassThrough({ autoDestroy: false });
    try {
      server.emit("upgrade", { url: "/api/peer/back/stream", headers: {}, socket }, socket, Buffer.alloc(0));
      await until(() => socket.writableEnded);
      expect(socket.read().toString()).toMatch(/^HTTP\/1\.1 401 /);
      const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      expect(() => socket.emit("error", error)).not.toThrow();
      expect(socket.destroyed).toBe(true);
    } finally {
      socket.destroy();
      app.db.close();
    }
  });

  it("lets the devices it reaches call it: requests, the raw stream, its ACP agent; off revokes", async () => {
    // The laptop reaches the relay directly and the server only through the relay; neither reaches it.
    const laptop = await node("laptop", { agents: { profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")] }] } });
    const relay = await node("relay", { node: { mode: "relay" } });
    const headers = { authorization: "Bearer owner-relay" };
    const url = relay.app.baseUrl;
    expect((await fetch(url + "/api/peers")).status).toBe(401);
    expect(await (await fetch(url + "/api/settings", { headers })).json()).toMatchObject({ agents: [], config: { node: { mode: "relay" } } });
    for (const route of ["/api/runs", "/api/peer/snapshot", "/api/peer/tools", "/api/agents", "/api/schedules", "/api/ide/cli"])
      expect((await fetch(url + route, { headers })).status, route).toBe(404);
    for (const route of ["/api/agents/quota/refresh", "/api/peer/exec", "/api/peer/tool", "/api/ask"])
      expect((await fetch(url + route, { method: "POST", headers })).status, route).toBe(404);
    const server = await node("server");
    await addPeer(relay.app, (await invite(server.app, { userId: "owner", url: server.app.baseUrl! })).code);
    await addPeer(laptop.app, (await invite(relay.app, { userId: "owner", url: relay.app.baseUrl! })).code);
    await addPeer(laptop.app, (await invite(server.app, { userId: "owner", url: "http://unreachable.invalid" })).code, { via: "relay" });

    expect(await peerJson(laptop.app, "server", "/api/diag")).toMatchObject({ node: "server" });
    await setServeBack(laptop.app, "relay", true);
    await setServeBack(laptop.app, "server", true);
    await until(() => backState(laptop.app, "relay").serving?.state === "connected" && backState(laptop.app, "server").serving?.state === "connected");
    await until(() => !!backState(server.app, "laptop").incoming?.online && !!backState(relay.app, "laptop").incoming?.online);
    // The server learned of the laptop from its connection alone.
    expect(findPeer(server.app, "laptop")).toMatchObject({ url: "", back: { token: expect.stringMatching(/^om_/) } });

    // Both can make authenticated requests over the reverse connection.
    expect(await peerJson<{ node: string }>(server.app, "laptop", "/api/diag")).toMatchObject({ node: "laptop" });
    expect(await peerJson<{ node: string }>(relay.app, "laptop", "/api/diag")).toMatchObject({ node: "laptop" });
    const exec = await peerJson<{ node: string }>(server.app, "laptop", "/api/peer/exec", { command: "diag", args: {} });
    expect(exec.node).toBe("laptop");

    // Here the download goes back through the relay over the laptop's own connection.
    if (!sqliteOnly("设备间拉取使用 SQLite 读事务和内存合并")) {
      const name = "abc1234567890def.pdf";
      writeFileSync(join(laptop.app.filesDir, name), "report");
      const copy = await fetchPeer(server.app, "laptop", { selection: { parts: ["files"], strip: true }, pollMs: 25, stallMs: 8000, retryMs: 100 });
      try {
        expect(copy.database!.manifest.home).toBe(laptop.home);
        expect(await copy.database!.assets.text("files/" + name)).toBe("report");
        expect(existsSync(copy.filesDir)).toBe(false);
        expect(existsSync(join(copy.dbDir, "omem.db"))).toBe(false);
        expect(existsSync(join(copy.dbDir, "pull-manifest.json"))).toBe(false);
        expect(existsSync(join(relay.home, "tmp", "pull-held"))).toBe(false);
      } finally { cleanupFetched(copy); }
    }

    // What comes this way is never "this machine": without a token it is refused.
    const raw = await openBack(server.app, "laptop");
    const answer = await new Promise<string>((ok) => {
      let text = "";
      raw.on("data", (d: Buffer) => (text += d.toString()));
      raw.on("close", () => ok(text));
      raw.write("GET /api/peers HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\n\r\n");
    });
    expect(answer).toMatch(/^HTTP\/1\.1 401/);

    // The laptop's agent as a backend of the server: the bridge runs as its own process and asks the
    // server's service for a stream; tools stay on the server.
    server.app.config.agents.profiles = [{ id: "laptop-fake", name: "Fake（laptop）", transport: "acp", command: "omem", args: [], env: { OMEM_HOME: server.home, OMEM_PORT: new URL(server.app.baseUrl!).port }, idleTimeoutMs: 60_000, peer: { id: "laptop", agent: "fake" } }];
    server.app.config.agents.default = "laptop-fake";
    await saveConfig(server.app.config, server.home);
    const { runId } = await ask(server.app, { userId: "owner", text: "反向连接能用吗" });
    const run = await waitForRun(server.app, runId!);
    expect(run.error).toBeNull();
    // The fake agent's answer lists the tools it was given: they are the server's, relayed from there.
    expect((run.output as { answer: string }).answer).toMatch(/^tools=\d+; search=/);

    // Off: the laptop says goodbye, the server forgets it, the token is gone.
    const token = findPeer(laptop.app, "server")!.serveBack!.token;
    await setServeBack(laptop.app, "server", false);
    expect(await userForToken(laptop.app, token)).toBeNull();
    await until(() => !findPeer(server.app, "laptop"));
    await expect(peerJson(relay.app, "laptop", "/api/diag")).resolves.toMatchObject({ node: "laptop" });
  }, 120_000);

  it("refuses a control connection without the owner's token", async () => {
    const device = await node("device3");
    const res = await fetch(`${device.app.baseUrl}/api/peer/back?node=x`, { headers: { connection: "Upgrade", upgrade: "omem-back" } }).catch((e: Error) => e);
    expect(res instanceof Error || res.status !== 101).toBe(true);
  }, 30_000);
});
