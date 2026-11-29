import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { startBridgeFixture } from "./bridge-fixture.ts";

const runBridgeRedirect: BrowserCommand<[307 | 308, number], void> = async (ctx, status, delayMs) => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture({ redirectDelayMs: delayMs });
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); const page = await context.newPage();
  await ext.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
  const keys = ["omem.connections", "omem.connection.active", "omem.assistant.sites", "omem.cdpMode"];
  const before = await ext.evaluate(keys => chrome.storage.local.get(keys), keys);
  try {
    await ext.evaluate(origin => chrome.storage.local.set({
      "omem.connections": [{ id: "bridge-redirect", name: "测试连接", url: origin, token: "om_fixture", kind: "local", createdAt: 1 }],
      "omem.connection.active": "bridge-redirect", "omem.assistant.sites": ["127.0.0.1"], "omem.cdpMode": "off",
    }), fixture.origin);
    await page.goto(fixture.origin);
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)!.id!, page.url());
    await page.locator("#allow").evaluate((el, status) => el.setAttribute("onclick", `fetch('/redirect/${status}',{method:'POST',body:'value=1'}).then(r=>r.text()).catch(e=>window.errors.push(e.message))`), status);
    const task = fixture.task("act", tabId, { steps: [{ id: "save", description: "提交测试单据", action: "click", locator: { css: "#allow" } }] });
    const deadline = Date.now() + 20_000;
    while (!fixture.results.has(task.taskId)) {
      if (Date.now() > deadline) throw new Error("等待重定向任务超时");
      await new Promise(r => setTimeout(r, 25));
    }
    const result = fixture.results.get(task.taskId)!;
    assert.equal(result.ok, false, JSON.stringify(result)); assert.match(result.error!, /重定向/);
    assert.equal(fixture.redirectResults[0]!.taskIds.includes(task.taskId), false, "响应头返回前不能交回任务成功");
    assert.deepEqual(fixture.writes, [`/redirect/${status}`]);
    assert.equal(fixture.judges.length, 1); assert.equal(new URL(fixture.judges[0]!.url).pathname, `/redirect/${status}`);
    assert.equal(fixture.judges[0]!.taskId, task.taskId);
    // lease 已结束的同一文档仍是本人的页面：按原生 fetch 跟随，不触发新的判定。
    const response = await page.evaluate(async status => {
      const r = await fetch(`/redirect/${status}`, { method: "POST", body: "value=2" });
      return { status: r.status, redirected: r.redirected, json: await r.json() };
    }, status);
    assert.equal(response.status, 200); assert.equal(response.redirected, true);
    assert.deepEqual(fixture.writes, [`/redirect/${status}`, `/redirect/${status}`, "/write/redirected"]);
    assert.equal(fixture.judges.length, 1);
  } finally {
    await ext.evaluate(async ({ keys, before }) => { await chrome.storage.local.remove(keys); await chrome.storage.local.set(before); }, { keys, before }).catch(() => undefined);
    await page.close(); await ext.close(); await fixture.close();
  }
};
export const bridgeRedirectCommands = { runBridgeRedirect };
