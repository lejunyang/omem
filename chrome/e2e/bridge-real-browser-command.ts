import { waitCondition } from "./wait-condition.ts";
import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { startOmem } from "./omem-browser-commands.ts";
import { connectViaAdmin, extensionIdOf } from "./admin-browser-commands.ts";

/** 临时 omem + 仓库 fake ACP；不启动本机 Agent，也不使用真实用户数据。 */
const runRealBridge: BrowserCommand<[], boolean> = async ctx => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const host = await startOmem();
  const ext = await context.newPage();
  const id = await extensionIdOf(context);
  await ext.goto(`chrome-extension://${id}/test-page.html`);
  const keys = ["omem.connections", "omem.connection.active", "omem.assistant.sites", "omem.cdpMode"];
  const saved = await ext.evaluate(keys => chrome.storage.local.get(keys), keys);
  try {
    await ext.evaluate(keys => chrome.storage.local.remove(keys), keys);
    await connectViaAdmin(context, ext, id, host.url);
    await ext.evaluate(() => chrome.storage.local.set({ "omem.assistant.sites": ["127.0.0.1"] }));
    await waitCondition(() => ext.evaluate(async () => (await chrome.runtime.sendMessage({ type: "omem-bridge:state" }))?.state?.connected), 10_000);
    const result = await ext.evaluate(async origin => {
      const values = await chrome.storage.local.get(["omem.connections", "omem.bridge.identity"]);
      const token = values["omem.connections"][0].token;
      const browserId = values["omem.bridge.identity"].id;
      const request = async (path: string, body?: unknown) => {
        const response = await fetch(origin + path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }) });
        if (!response.ok) throw new Error("真实通道接口失败 " + response.status + " " + await response.text());
        return response.json();
      };
      const watch = await request("/api/browser/bridge/watch");
      const input = { browserId, presence: false, method: "POST", url: "https://example.test/order", body: '{"value":1}', contentType: "application/json", page: { url: "https://example.test/" } };
      const judged = await request("/api/browser/bridge/judge", input);
      const pending = await request("/api/browser/bridge/pending?browser=" + browserId);
      const answer = await chrome.runtime.sendMessage({ type: "omem-bridge:answer", askId: judged.askId, approved: true, choice: 0 });
      const final = await request("/api/browser/bridge/judge", { ...input, askId: judged.askId });
      return { watch, judged, pending, answer, final };
    }, host.url);
    assert.deepEqual(result.watch.siteWriteMethods, ["POST", "PUT", "PATCH", "DELETE"]);
    assert.equal(result.judged.decision, "pending");
    assert.ok(result.pending.pending.some((p: { askId: string }) => p.askId === result.judged.askId));
    assert.equal(result.answer.ok, true, JSON.stringify(result.answer)); assert.equal(result.final.decision, "allow");
    return true;
  } finally {
    await ext.evaluate(async ({ keys, saved }) => { await chrome.storage.local.remove(keys); await chrome.storage.local.set(saved); }, { keys, saved }).catch(() => undefined);
    await ext.close(); host.stop();
  }
};
export const realBridgeCommands = { runRealBridge };
