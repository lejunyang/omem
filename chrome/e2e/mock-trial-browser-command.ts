import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { BrowserContext } from "playwright";
import type { BrowserCommand } from "vitest/node";
import type { MockCommands, MockReply } from "../src/shared/mock/mock-messages.ts";
import type { MockSet } from "../src/shared/mock/mock-sync-types.ts";
import { extensionPage } from "./record-browser-commands.ts";

export const runMockTrial: BrowserCommand<[boolean, boolean]> = async (ctx, reserved, cdp) => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const api = { id: "items", label: "订单", match: { method: "GET", path: "/items" },
    variants: [{ id: "saved", label: "已保存", body: "saved" }] };
  const saved: MockSet = {
    id: "orders", revision: 1, space: "personal", name: "订单集", repo: null, sites: [{ host: "127.0.0.1" }],
    scenes: [], content: { interfaces: [api], scenes: [], switches: [], dimensions: [], flows: [] },
  };
  const id = reserved ? "new-orders" : saved.id;
  const scene = { id: "refund", label: "退款", switches: ["refunded"] };
  const result = { name: reserved ? "退款集" : saved.name, sites: saved.sites, repo: null,
    content: { ...saved.content, scenes: [scene], switches: [{ id: "refunded", label: "已退款", variants: { items: "refund" } }],
      interfaces: [{ ...api, variants: [...api.variants, { id: "refund", label: "已退款", body: "refund" },
        { id: "pending", label: "处理中", body: "pending" }] }] } };
  const { content, ...summary } = saved;
  const writes: string[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url!, "http://localhost").pathname;
    if (path === "/orders") { res.setHeader("content-type", "text/html"); res.end("<title>订单</title>"); return; }
    if (path === "/items") { res.end("upstream"); return; }
    res.setHeader("content-type", "application/json");
    if (req.method !== "GET") writes.push(path);
    if (path === "/api/mocks") res.end(JSON.stringify({ sets: [summary] }));
    else if (path === "/api/mocks/orders") res.end(JSON.stringify(saved));
    else if (path === "/api/mocks/" + id + "/proposals") res.end(JSON.stringify({
      id: "proposal", setId: id, status: "pending", space: saved.space, baseRevision: reserved ? 0 : 1, result,
      changes: [], runId: null, createdAt: "2026-01-01T00:00:00Z",
    }));
    else { res.statusCode = 404; res.end("{}"); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const ext = await extensionPage(context);
  const page = await context.newPage();
  try {
    await ext.evaluate(({ url, cdp }) => chrome.storage.local.set({
      "omem.connections": [{ id: "trial", kind: "local", name: "测试", url, token: "om_test", createdAt: 1 }],
      "omem.connection.active": "trial", "omem.cdpMode": cdp ? "on" : "off",
    }), { url: origin, cdp });
    await page.goto(origin + "/orders");
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url)!.id!, page.url());
    function send<K extends keyof MockCommands>(op: K, args: MockCommands[K]["args"]): Promise<MockReply<K>> {
      return ext.evaluate(message => chrome.runtime.sendMessage(message), { type: "omem-mock:command", tabId, op, ...args });
    }
    async function command<K extends keyof MockCommands>(op: K, args: MockCommands[K]["args"]): Promise<MockCommands[K]["value"]> {
      const reply = await send(op, args);
      assert.ok(reply.ok, op + " " + (reply.ok ? "" : reply.error));
      return reply.value;
    }
    const items = () => page.evaluate(async () => (await fetch("/items")).text());
    const before = await command("change", { mutation: { kind: "sets", ids: [saved.id] } });
    assert.equal(await items(), "saved");
    await command("try", { id, proposal: "proposal" });
    const selectScene = { mutation: { kind: "scene", setId: id, id: scene.id } } as const;
    await command("change", selectScene);
    assert.equal(await items(), "refund");
    const view = await command("state", {});
    assert.deepEqual(view.sets.filter(s => s.id === id), [{ ...summary, id, name: result.name,
      revision: reserved ? 0 : saved.revision, scenes: [{ id: scene.id, label: scene.label }] }]);
    assert.deepEqual((await command("get", { id })).content, result.content);
    await command("change", { mutation: { kind: "override", setId: id, id: "items", value: "pending" } });
    await page.reload();
    assert.equal(await items(), "pending");
    const ended = await command("endTrial", {});
    assert.equal(await items(), "saved");
    assert.deepEqual(ended.sets, before.sets);
    assert.deepEqual(ended.state.setIds, before.state.setIds);
    assert.deepEqual(ended.state.selections, before.state.selections);
    assert.deepEqual((await command("get", { id: saved.id })).content, content);
    assert.equal((await send("change", selectScene)).ok, false);
    if (reserved) assert.equal((await send("get", { id })).ok, false);
    assert.deepEqual(writes, []);
  } finally {
    await ext.evaluate(() => chrome.storage.local.remove(["omem.connections", "omem.connection.active", "omem.cdpMode"]));
    await Promise.all([page.close(), ext.close()]);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
};
