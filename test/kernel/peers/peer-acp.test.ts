import { mkdirSync, mkdtempSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ask } from "../../../src/kernel/agent/jobs.ts";
import { runRole } from "../../../src/kernel/agent/run/runner.ts";
import { auditLog } from "../../../src/kernel/identity/permissions.ts";
import { setGrants } from "../../../src/kernel/peers/mesh.ts";
import { serviceAccount } from "../../../src/kernel/peers/federation.ts";
import { createUser, personalSpaceId, userForToken } from "../../../src/core/users.ts";
import { waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { addPeer, findPeer, invite, removePeer } from "../../../src/kernel/peers/peers.ts";
import { allProfiles, saveConfig } from "../../../src/core/config.ts";
import { listMemories } from "../../../src/context/memory/store.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { boot } from "../../../src/main.ts";
import { readyHome } from "../../helpers.ts";

const servers: { close(): Promise<unknown> }[] = [];
afterAll(async () => {
  // The laptop first: its agent session holds connections open on the others.
  for (const s of servers.reverse()) await s.close();
});

async function node(id: string, config: object) {
  const home = mkdtempSync(join(tmpdir(), `omem-peeracp-${id}-`));
  writeFileSync(join(home, "config.json"), JSON.stringify(config));
  const b = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  b.app.config.node = { id };
  b.app.config.token = `owner-${id}`;
  servers.push(b.server);
  return { app: b.app, home };
}

describe("an ACP agent of another device", () => {
  it("runs there and uses this machine's tools through the connection", async () => {
    // The device has the agent; the laptop has none of its own and reaches the device through a relay.
    const device = await node("device", { agents: { profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")] }] } });
    const relay = await node("relay", {});
    const laptop = await node("laptop", {});
    await addPeer(relay.app, (await invite(device.app, { userId: "owner", url: device.app.baseUrl! })).code);
    await addPeer(laptop.app, (await invite(relay.app, { userId: "owner", url: relay.app.baseUrl! })).code);
    await addPeer(laptop.app, (await invite(device.app, { userId: "owner", url: "http://unreachable.invalid" })).code, { via: "relay" });
    laptop.app.config.agents.profiles = [{ id: "device-fake", name: "Fake（device）", transport: "acp", command: "omem", args: [], env: { OMEM_HOME: laptop.home }, idleTimeoutMs: 60_000, peer: { id: "device", agent: "fake" } }];
    laptop.app.config.agents.default = "device-fake";
    await saveConfig(laptop.app.config, laptop.home);
    const profile = allProfiles(laptop.app.config).find((p) => p.id === "device-fake")!;
    expect(profile.args.slice(-4)).toEqual(["peer", "acp", "device", "fake"]);

    await importText(laptop.app, "personal", { title: "约定", text: "每周四下午三点和小王同步项目A进度。" });
    const { runId } = await ask(laptop.app, { userId: "owner", text: "和小王什么时候同步" });
    const run = await waitForRun(laptop.app, runId!);
    expect(run.error).toBeNull();
    // The search and the memory happened here, on the laptop's library.
    expect((run.output as { answer: string }).answer).toMatch(/search=1\. 材料/);
    expect((await listMemories(laptop.app, {})).map((m) => m.content)).toContain("FAKE: 和小王什么时候同步");
    expect((await listMemories(device.app, {})).map((m) => m.content)).not.toContain("FAKE: 和小王什么时候同步");
  }, 90_000);

  it.each(["paired", "lent"])("enforces the %s device's member rule in the launched process", async (connection) => {
    const device = await node("device-gate", {
      agents: { profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "peer-gate" } }] },
    });
    const laptop = await node("laptop-gate", {});
    const actor = connection === "paired" ? "reader" : await serviceAccount(device.app, "Borrower");
    if (connection === "lent") await setGrants(device.app, actor, [{ kind: "ai", name: "fake" }]);
    device.app.config.security.operationRules = [{ id: "member-write", revision: 1, enabled: true, scope: { members: [actor] }, match: { kind: "command", executable: "acme" }, action: "deny" }];
    await addPeer(laptop.app, (await invite(device.app, { url: device.app.baseUrl, userId: connection === "lent" ? actor : "owner" })).code);
    laptop.app.config.agents.profiles = [{ id: "remote", transport: "acp", command: "omem", args: [], env: { OMEM_HOME: laptop.home }, idleTimeoutMs: 60_000, peer: { id: "device-gate", agent: "fake" } }];
    await saveConfig(laptop.app.config, laptop.home);
    const member = await createUser(laptop.app, { id: "reader", name: "Reader" });
    const result = await runRole(laptop.app, { role: "summarizer", profileId: "remote", userId: member.id, spaceId: personalSpaceId(member.id), runId: null, task: "检查命令规则" });
    const env = JSON.parse(result.text);
    expect(env.url).toBe(device.app.baseUrl);
    expect(env.path.split(delimiter)[0]).toBe(join(device.home, "bin", "guarded"));
    expect(env.status).toBe(126);
    expect(await auditLog(device.app)).toContainEqual(expect.objectContaining({ actor, action: "command.deny", target: "acme" }));
  }, 60_000);

  it("refuses without the owner's token and for agents the device does not have", async () => {
    const { connectAcp } = await import("../../../src/kernel/peers/peer-acp.ts");
    const device = await node("device2", {});
    const laptop = await node("laptop2", {});
    await addPeer(laptop.app, (await invite(device.app, { userId: "owner", url: device.app.baseUrl! })).code);
    await expect(connectAcp(laptop.app, "device2", "nope")).rejects.toThrow(/没有可用的 Agent nope/);
    // Saving failed: adding or removing an Agent must not change the in-memory configuration.
    const config = join(laptop.home, "config.json");
    const withBrokenConfig = async <T>(action: () => Promise<T>) => {
      renameSync(config, config + ".saved");
      mkdirSync(config);
      try { return await action(); } finally {
        rmdirSync(config);
        renameSync(config + ".saved", config);
      }
    };
    const toggle = async (use: boolean, fail = false) => {
      const save = () => fetch(`${laptop.app.baseUrl}/api/peer/agents`, {
        method: "POST", headers: { authorization: "Bearer owner-laptop2", "content-type": "application/json" },
        body: JSON.stringify({ peer: "device2", agent: "fake", use }),
      });
      const res = await (fail ? withBrokenConfig(save) : save());
      await res.text();
      expect(res.ok).toBe(!fail);
    };
    const before = structuredClone(laptop.app.config.agents);
    const { notify, agents: { roles } } = laptop.app.config;
    await toggle(true, true);
    expect(laptop.app.config.agents).toEqual(before);
    await toggle(true);
    expect(laptop.app.config.notify).toBe(notify);
    expect(laptop.app.config.agents.roles).toBe(roles);
    expect(laptop.app.config.agents.profiles.some(p => p.id === "device2-fake")).toBe(true);
    laptop.app.config.agents.default = "device2-fake";
    const enabled = structuredClone(laptop.app.config.agents);
    await toggle(false, true);
    expect(laptop.app.config.agents).toEqual(enabled);
    await toggle(false);
    expect(laptop.app.config.agents.profiles).toEqual(before.profiles);
    expect(laptop.app.config.agents.default).toBeUndefined();

    // Unpairing still revokes the device immediately. A retry can clean up the remaining profiles.
    await toggle(true);
    const token = findPeer(laptop.app, "device2")!.token;
    await expect(withBrokenConfig(() => removePeer(laptop.app, "device2"))).rejects.toThrow(/已移除.*已撤销.*Agent.*omem peer remove/);
    expect(findPeer(laptop.app, "device2")).toBeNull();
    expect(await userForToken(device.app, token)).toBeNull();
    expect(laptop.app.config.agents.profiles.some(p => p.id === "device2-fake")).toBe(true);
    await removePeer(laptop.app, "device2");
    expect(laptop.app.config.agents.profiles).toEqual(before.profiles);
    const res = await fetch(`${device.app.baseUrl}/api/peer/acp?agent=fake`, { headers: { connection: "Upgrade", upgrade: "omem-acp" } }).catch((e: Error) => e);
    expect(res instanceof Error || res.status !== 101).toBe(true);
  }, 30_000);
});
