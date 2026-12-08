import { waitCondition } from "./wait-condition.ts";
import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { bridgeHtml, startBridgeFixture } from "./bridge-fixture.ts";
import { runBridgeConfig } from "./bridge-config-command.ts";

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
    // 配置与标题、普通文本并列，结构化遮盖必须在正文分页和选择器截断前完成。
    const configs = {
      object: { credential: { user: "sample", value: "object-secret".repeat(300) }, amount: 5 },
      array: [{ credential: [{ value: "array-secret" }], amount: 7 }],
    };
    await page.evaluate(configs => {
      const section = document.createElement("section"); section.id = "configs";
      section.innerHTML = '<h2>项目 A 配置</h2><pre id="object-config"></pre><div><code id="array-config"></code></div><p>普通说明仍可读</p>';
      section.querySelector("pre")!.textContent = JSON.stringify(configs.object, null, 2);
      // 高亮拆出的子节点不能让外层完整配置退回文本遮盖。
      for (const part of ["[", JSON.stringify(configs.array[0]), "]"]) {
        const span = document.createElement("span"); span.textContent = part; section.querySelector("code")!.append(span);
      }
      document.body.append(section);
    }, configs);
    const selectors = { object: "#object-config", array: "#array-config" };
    const expected = { object: ['{\n "credential": "[REDACTED]",\n "amount": 5\n}'], array: ['[{"credential":"[REDACTED]","amount":7}]'] };
    // 直接检查隔离执行器的输出，避免后台二次遮盖掩盖页面入口的漏值。
    const raw = await ext.evaluate(async ({ tabId, origin, selectors }) => {
      const [reply] = await chrome.scripting.executeScript({ target: { tabId }, func: (origin, selectors) =>
        (globalThis as any).__omemActuator({ kind: "read", start: 0, limit: 200_000, selectors }, ["project-a.test"], origin + "/page", Date.now() + 15_000), args: [origin, selectors] });
      return reply!.result;
    }, { tabId, origin, selectors });
    assert.equal(raw.ok, true); assert.deepEqual(raw.data, expected);
    assert.ok(!/object-secret|array-secret|sample/.test(JSON.stringify(raw)));
    let start = 0; const parts: string[] = [];
    do {
      const task = fixture.task("read", tabId, { origin, start, limit: 31, selectors });
      await waitCondition(() => fixture.results.has(task.taskId));
      const output = fixture.results.get(task.taskId)!;
      assert.equal(output.ok, true, JSON.stringify(output));
      assert.ok(!/object-secret|array-secret|sample/.test(JSON.stringify(output)));
      assert.deepEqual(output.result?.data, expected);
      parts.push(output.result?.text as string); start = output.result?.nextStart as number;
    } while (start !== undefined);
    const whole = parts.join("");
    assert.ok(whole.includes('"amount": 5')); assert.ok(whole.includes('"amount":7')); assert.ok(whole.includes("普通说明仍可读"));
    assert.equal(await page.locator("#object-config").textContent(), JSON.stringify(configs.object, null, 2), "读取不能改原页面");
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
    // 主、子文档共用测试页。主触发按钮需独立定位，才能走到子文档的判定错误。
    await page.locator("#allow").evaluate(el => { el.id = "child-trigger"; el.setAttribute("onclick", `
      const child=document.querySelector('#internal-frame').contentWindow;
      const send=()=>child.write('allow');
      if(child.taskActive) send();
      else child.document.addEventListener('omem:gate-state',function ready(event){
        if(!JSON.parse(event.detail).active)return;
        child.document.removeEventListener('omem:gate-state',ready);send();
      });
    `); });
    const childTask = fixture.task("act", tabId, { origin, steps: [{ id: "child-internal", action: "click", locator: { css: "#child-trigger" } }] });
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
export const bridgeHttpCommands = { runBridgeHttp, runBridgeConfig };
