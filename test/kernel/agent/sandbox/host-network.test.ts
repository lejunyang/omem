import { createServer } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { ClientSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";
import { expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { claimHost, recordHost, startHosted, type HostedChild } from "../../../../src/kernel/agent/host/hosted.ts";

it("keeps the egress stream in the host while omem is away, and asks the new omem about later requests", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-network-host-"));
  const first = await testApp(home);
  const r = await createRun(first, { userId: "owner", kind: "agent", title: "读网络材料", spaceId: "personal" });
  let finishStream: (() => void) | undefined;
  const external = createServer((req, res) => {
    if (req.url === "/stream") { res.write("before"); finishStream = () => res.end("after"); }
    else res.end("next");
  });
  await new Promise<void>(resolve => external.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(external.address() as { port: number }).port}`;
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\omem-network-test-${Date.now()}` : join(home, "network.sock");
  const env = { ...process.env, FAKE_MODE: "host-network", FAKE_NETWORK_SOCKET: socket, FAKE_NETWORK_URL: url, FAKE_PROMPT_LOG: join(home, "prompts") };
  const child = startHosted(process.execPath, [resolve("test/fake-acp-agent.ts")], { cwd: home, env, extra: [] }, {
    home, runId: r.id, id: `hn${Date.now().toString(36)}`, graceMs: 20_000,
    egress: { dir: join(home, "network-tmp"), socket, home, inspect: [], env: {} },
  });
  const client = (c: HostedChild, text: (t: string) => void) => new ClientSideConnection(() => ({
    requestPermission: async () => ({ outcome: { outcome: "cancelled" as const } }),
    sessionUpdate: async p => { if (p.update.sessionUpdate === "agent_message_chunk" && p.update.content.type === "text") text(p.update.content.text); },
  }), ndJsonStream(Writable.toWeb(c.stdin), Readable.toWeb(c.stdout) as unknown as ReadableStream<Uint8Array>));
  let originalChecks = 0;
  child.setPolicy({ needsBody: () => false, check: async () => { originalChecks++; return { allowed: true }; } });
  await child.ready;
  const before = client(child, () => {});
  const init = await before.initialize({ protocolVersion: 1, clientCapabilities: {} });
  const session = await before.newSession({ cwd: home, mcpServers: [] });
  await recordHost(first, child, { runId: r.id, slot: "network" }, { profileId: "fake", cwd: home, sessionId: session.sessionId, agent: "fake", caps: init.agentCapabilities, system: false, resumed: false });
  void before.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "读材料" }] }).catch(() => {});
  await expect.poll(() => !!finishStream, { timeout: 10_000 }).toBe(true);
  child.detach();
  finishStream!();
  const next = await testApp(home);
  let taken: Awaited<ReturnType<typeof claimHost>>;
  try {
    taken = await claimHost(next, { runId: r.id, slot: "network" }, "fake", home);
    expect(taken).toBeTruthy();
    let laterChecks = 0, text = "";
    taken!.child.setPolicy({ needsBody: () => false, check: async () => { laterChecks++; return { allowed: true }; } });
    const after = client(taken!.child, t => text += t);
    await after.extMethod("_omem/await_turn", {});
    expect(JSON.parse(text)).toMatchObject({ first: "beforeafter", second: "next", pid: child.pid });
    expect(originalChecks).toBe(1);
    expect(laterChecks).toBe(1);
    expect(readFileSync(join(home, "prompts"), "utf8").trim().split("\n")).toHaveLength(1);
    taken!.child.hostedStop();
  } finally {
    child.hostedStop();
    await new Promise<void>(resolve => external.close(() => resolve()));
    first.db.close(); next.db.close();
  }
}, 30_000);
