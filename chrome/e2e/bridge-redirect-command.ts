import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { startBridgeFixture } from "./bridge-fixture.ts";

const runBridgeRedirect: BrowserCommand<[307 | 308, number, "fetch" | "xhr" | "xhr-mock"], void> = async (ctx, status, delayMs, transport) => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture({ redirectDelayMs: delayMs, redirectMock: transport === "xhr-mock", delayMs: 100 });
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
    if (transport === "xhr-mock") {
      const reply = await ext.evaluate(tabId => chrome.runtime.sendMessage({ type: "omem-mock:command", tabId, op: "change", mutation: { kind: "sets", ids: ["bridge-mock"] } }), tabId);
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.equal(reply.value.compiled[0]?.interfaceId, "redirect");
      assert.equal(reply.value.compiled[0]?.variant.passthrough, true);
    }
    if (transport === "fetch") await page.locator("#allow").evaluate((el, status) => el.setAttribute("onclick", `fetch('/redirect/${status}',{method:'POST',body:'value=1'}).then(r=>r.text()).catch(e=>window.errors.push(e.message))`), status);
    else await page.locator("#allow").evaluate((el, status) => el.setAttribute("onclick", `const x=new XMLHttpRequest();x.open('POST','/redirect/${status}');x.onerror=()=>window.errors.push('xhr error');x.send('value=1')`), status);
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
    if (transport === "xhr-mock") {
      const hits = await ext.evaluate(tabId => chrome.runtime.sendMessage({ type: "omem-mock:command", tabId, op: "hits" }), tabId);
      assert.equal(hits.ok, true); assert.equal(hits.value.length, 1);
      assert.equal(hits.value[0].interfaceId, "redirect"); assert.equal(hits.value[0].returned, false);
    }
    // 同一文档任务已结束，手动 fetch / XHR（包括 Mock 透传）仍正常跟随，不触发判定。
    const response = transport === "fetch" ? await page.evaluate(async status => {
      const r = await fetch(`/redirect/${status}`, { method: "POST", body: "value=2" });
      return { status: r.status, redirected: r.redirected, json: await r.json() };
    }, status) : await page.evaluate(status => new Promise<{ status: number; redirected: boolean }>((resolve, reject) => {
      const xhr = new XMLHttpRequest(); xhr.open("POST", `/redirect/${status}`);
      xhr.onload = () => resolve({ status: xhr.status, redirected: xhr.responseURL.endsWith("/write/redirected") });
      xhr.onerror = () => reject(new Error("手动 XHR 失败")); xhr.send("value=2");
    }), status);
    assert.equal(response.status, 200); assert.equal(response.redirected, true);
    assert.deepEqual(fixture.writes, [`/redirect/${status}`, `/redirect/${status}`, "/write/redirected"]);
    assert.equal(fixture.judges.length, 1);
  } finally {
    await ext.evaluate(async ({ keys, before }) => { await chrome.storage.local.remove(keys); await chrome.storage.local.set(before); }, { keys, before }).catch(() => undefined);
    await page.close(); await ext.close(); await fixture.close();
  }
};
export const bridgeRedirectCommands = { runBridgeRedirect };
