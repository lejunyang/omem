import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { startBridgeFixture } from "./bridge-fixture.ts";

const runBridgeInitialize: BrowserCommand<["gate-first" | "rules-first", "navigate" | "open_tab" | "manual"], void> = async (ctx, order, mode) => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture();
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); const original = await context.newPage(); let page = original;
  await ext.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
  const keys = ["omem.connections", "omem.connection.active", "omem.assistant.sites", "omem.cdpMode"];
  const before = await ext.evaluate(keys => chrome.storage.local.get(keys), keys);
  try {
    await ext.evaluate(origin => chrome.storage.local.set({
      "omem.connections": [{ id: "bridge-initial", name: "测试连接", url: origin, token: "om_fixture", kind: "local", createdAt: 1 }],
      "omem.connection.active": "bridge-initial", "omem.assistant.sites": ["127.0.0.1"], "omem.cdpMode": "off",
    }), fixture.origin);
    await original.goto(fixture.origin);
    // 至少一次已授权页面任务，确保下一文档由真实 document_start 脚本接管。
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)!.id!, original.url());
    const read = fixture.task("read", tabId, { limit: 10 });
    async function result(taskId: string) {
      const deadline = Date.now() + 20_000;
      while (!fixture.results.has(taskId)) { if (Date.now() > deadline) throw new Error("等待初始化任务超时"); await new Promise(r => setTimeout(r, 25)); }
      return fixture.results.get(taskId)!;
    }
    assert.equal((await result(read.taskId)).ok, true);
    const url = fixture.origin + "/initialize?order=" + order;
    if (mode === "manual") await original.goto(url);
    else {
      const opened = mode === "open_tab" ? context.waitForEvent("page") : undefined;
      const task = fixture.task("act", tabId, { steps: [
        { id: "open", description: "打开测试单据", action: mode, value: url, ...(mode === "open_tab" && { tab: "new_background" }) },
        { id: "ready", description: "等待初始化完成", action: "wait_for", locator: { css: "#initialized" } },
      ] });
      if (opened) page = await opened;
      const output = await result(task.taskId); assert.equal(output.ok, true, JSON.stringify(output));
      assert.equal(fixture.judges.length, 1); assert.equal(fixture.judges[0]!.taskId, task.taskId);
      assert.deepEqual(fixture.events, ["judge:/write/initial", "write:/write/initial"]);
    }
    await page.locator("#initialized").waitFor();
    const delivered = await page.evaluate(() => (window as any).order as string[]);
    const gate = delivered.indexOf("omem:gate-state"); const rules = delivered.indexOf("omem:hook-rules");
    assert.equal(delivered[0], "post-start", JSON.stringify(delivered));
    assert.ok(gate > 0 && rules > 0, JSON.stringify(delivered));
    assert.equal(gate < rules, order === "gate-first", JSON.stringify(delivered));
    assert.deepEqual(fixture.writes, ["/write/initial"]);
    if (mode === "manual") { assert.equal(fixture.judges.length, 0); assert.deepEqual(fixture.events, ["write:/write/initial"]); }
  } finally {
    await ext.evaluate(async ({ keys, before }) => { await chrome.storage.local.remove(keys); await chrome.storage.local.set(before); }, { keys, before }).catch(() => undefined);
    if (page !== original) await page.close();
    await original.close(); await ext.close(); await fixture.close();
  }
};
export const bridgeInitializeCommands = { runBridgeInitialize };
