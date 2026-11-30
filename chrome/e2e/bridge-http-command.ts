import { waitCondition } from "./wait-condition.ts";
import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { bridgeHtml, startBridgeFixture } from "./bridge-fixture.ts";

/** 用 route 提供非回环 HTTP 页面，不依赖系统 hosts，也不用本人的浏览器。 */
const runBridgeHttp: BrowserCommand<[], void> = async ctx => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture();
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); const page = await context.newPage();
  await ext.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
  const keys = ["omem.connections", "omem.connection.active", "omem.assistant.sites", "omem.cdpMode"];
  const before = await ext.evaluate(keys => chrome.storage.local.get(keys), keys);
  const origin = "http://project-a.test";
  try {
    await page.route(origin + "/**", route => new URL(route.request().url()).pathname === "/read"
      ? route.fulfill({ contentType: "application/json", body: '{"pwd":"read-secret","ticket":"fetch-secret","value":7}' })
      : route.fulfill({ contentType: "text/html", body: bridgeHtml.replace("</body>", '<p>pwd=page-secret ticket=page-ticket normal=visible</p></body>') }));
    await ext.evaluate(url => chrome.storage.local.set({
      "omem.connections": [{ id: "bridge-http", name: "测试连接", url, token: "om_fixture", kind: "local", createdAt: 1 }],
      "omem.connection.active": "bridge-http", "omem.assistant.sites": ["project-a.test"], "omem.cdpMode": "off"
    }), fixture.origin);
    await waitCondition(() => ext.evaluate(async () => (await chrome.runtime.sendMessage({ type: "omem-bridge:state" })).state.connected));
    await page.goto(origin + "/page");
    assert.equal(await page.evaluate(() => isSecureContext), false);
    assert.equal(await page.evaluate(() => typeof crypto.randomUUID), "undefined");
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)!.id!, page.url());
    for (const kind of ["read", "fetch"] as const) {
      const task = fixture.task(kind, tabId, { origin, ...(kind === "fetch" && { path: "/read" }) });
      const deadline = Date.now() + 25_000;
      while (!fixture.results.has(task.taskId)) {
        if (Date.now() > deadline) throw new Error("读取遮盖结果超时");
        await new Promise(r => setTimeout(r, 50));
      }
      const output = fixture.results.get(task.taskId)!;
      assert.equal(output.ok, true, JSON.stringify(output));
      assert.ok(String(output.result?.text).includes("[REDACTED]"));
      assert.ok(!/page-secret|page-ticket|read-secret|fetch-secret/.test(JSON.stringify(output)));
    }
    await page.locator("#deny").evaluate(el => el.setAttribute("onclick", "window.write('deny?token=private')"));
    for (const mode of ["deny", "internal"] as const) {
      if (mode === "internal") await page.evaluate(() => {
        window.Headers = class { constructor() { throw new Error("测试判定内部错误"); } } as typeof Headers;
      });
      const task = fixture.task("act", tabId, { origin, steps: [{ id: mode, action: "click", locator: { css: mode === "deny" ? "#deny" : "#allow" } }] });
      const deadline = Date.now() + 25_000;
      while (!fixture.results.has(task.taskId)) {
        if (Date.now() > deadline) throw new Error("HTTP 失败回传超时");
        await new Promise(r => setTimeout(r, 50));
      }
      const output = fixture.results.get(task.taskId)!;
      assert.equal(output.ok, false, JSON.stringify(output));
      assert.deepEqual(output.result?.steps, []);
      assert.match(output.error!, mode === "deny" ? /规则拒绝/ : /测试判定内部错误/);
    }
    await page.evaluate(origin => {
      const frame = document.createElement("iframe"); frame.id = "internal-frame"; frame.src = origin + "/frame"; document.body.append(frame);
    }, origin);
    const frame = page.frameLocator("#internal-frame");
    await frame.locator("#allow").waitFor();
    const child = page.frames().find(frame => frame.url() === origin + "/frame")!;
    await child.evaluate(() => {
      (window as any).taskActive = false;
      document.addEventListener("omem:gate-state", event => { (window as any).taskActive = JSON.parse((event as CustomEvent).detail).active; });
      window.Headers = class { constructor() { throw new Error("子文档判定内部错误"); } } as typeof Headers;
    });
    await page.locator("#allow").evaluate(el => el.setAttribute("onclick", `
      const child=document.querySelector('#internal-frame').contentWindow;
      const send=()=>child.write('allow');
      if(child.taskActive) send();
      else child.document.addEventListener('omem:gate-state',function ready(event){
        if(!JSON.parse(event.detail).active)return;
        child.document.removeEventListener('omem:gate-state',ready);send();
      });
    `));
    const childTask = fixture.task("act", tabId, { origin, steps: [{ id: "child-internal", action: "click", locator: { css: "#allow" } }] });
    const childDeadline = Date.now() + 25_000;
    while (!fixture.results.has(childTask.taskId)) {
      if (Date.now() > childDeadline) throw new Error("子文档失败回传超时");
      await new Promise(r => setTimeout(r, 50));
    }
    const childResult = fixture.results.get(childTask.taskId)!;
    assert.equal(childResult.ok, false, JSON.stringify(childResult));
    assert.deepEqual(childResult.result?.steps, []);
    assert.match(childResult.error!, /子文档判定内部错误/);
    assert.equal(fixture.judges.length, 1);
    assert.equal(new URL(fixture.judges[0]!.url).searchParams.get("token"), "[REDACTED]");
    assert.equal(JSON.parse(fixture.judges[0]!.body!).token, "[REDACTED]");
    assert.deepEqual(fixture.judges[0]!.redactedBodyPaths, ["$.token"]);
    assert.deepEqual(fixture.writes, []);
  } finally {
    await page.close();
    await ext.evaluate(async ({ keys, before }) => { await chrome.storage.local.remove(keys); await chrome.storage.local.set(before); }, { keys, before });
    await ext.close(); await fixture.close();
  }
};
export const bridgeHttpCommands = { runBridgeHttp };
