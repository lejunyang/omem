import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { startBridgeFixture } from "./bridge-fixture.ts";
import { waitCondition } from "./wait-condition.ts";

/** 高亮节点里的敏感子值必须继承父字段遮盖，普通缩进配置在实际截图期间保持可见。 */
export const runBridgeConfig: BrowserCommand<[], void> = async ctx => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture();
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); const page = await context.newPage();
  const origin = "http://project-a.test";
  try {
    await ext.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
    await page.route(origin + "/**", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><meta charset="utf-8">
      <h1>项目 A 配置</h1><pre id="ordinary">{\n  "amount": 9,\n  "items": [1, 2]\n}</pre>
      <pre id="config">{\n  "credential": <span id="credential">{"user":"sample","value":<span id="value">"object-private"</span>}</span>,
      "items": [{"credential": <span id="array">[<span id="array-value">{"value":"array-private"}</span>]</span>,"amount":<span id="amount">7</span>}]
      }</pre><p>普通说明仍可读</p><p>pwd=<span id="plain-value">text-private</span></p>` }));
    await ext.evaluate(url => chrome.storage.local.set({
      "omem.connections": [{ id: "bridge-config", name: "测试连接", url, token: "om_fixture", kind: "local", createdAt: 1 }],
      "omem.connection.active": "bridge-config", "omem.assistant.sites": ["project-a.test"], "omem.cdpMode": "off"
    }), fixture.origin);
    await waitCondition(() => ext.evaluate(async () => (await chrome.runtime.sendMessage({ type: "omem-bridge:state" })).state.connected));
    await page.goto(origin + "/page");
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)!.id!, page.url());
    const selectors = { parent: "#credential", value: "#value", array: "#array", arrayValue: "#array-value", amount: "#amount", config: "#config", ordinary: "#ordinary", plain: "#plain-value" };
    const invoke = (command: unknown) => ext.evaluate(async ({ tabId, command, origin }) => {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["inject/dom-actuator.js"] });
      const [reply] = await chrome.scripting.executeScript({ target: { tabId }, func: (c, origin) =>
        (globalThis as any).__omemActuator(c, ["project-a.test"], origin + "/page", Date.now() + 15_000), args: [command, origin] });
      return reply!.result;
    }, { tabId, command, origin });
    const raw = await invoke({ kind: "read", start: 0, limit: 200_000, selectors });
    assert.equal(raw.ok, true);
    assert.ok(!/object-private|array-private|text-private|sample/.test(JSON.stringify(raw)));
    assert.deepEqual(raw.data.amount, ["7"]);
    assert.deepEqual(JSON.parse(raw.data.config[0]), { credential: "[REDACTED]", items: [{ credential: "[REDACTED]", amount: 7 }] });
    const ordinaryBefore = await page.locator("#ordinary").screenshot();
    assert.equal((await invoke({ kind: "capture-hide" })).ok, true);
    try {
      assert.equal(await page.locator("#ordinary").isVisible(), true, "普通缩进配置应留在截图里");
      assert.equal(await page.locator("#amount").isVisible(), true, "同一配置中的普通子字段应可见");
      for (const id of ["credential", "value", "array", "array-value", "plain-value"]) assert.equal(await page.locator("#" + id).isVisible(), false);
      assert.deepEqual(await page.locator("#ordinary").screenshot(), ordinaryBefore, "普通配置截图像素不变");
    } finally { await invoke({ kind: "capture-restore" }); }
    assert.equal(await page.locator("#value").isVisible(), true);
    // 在真正 browser_read 的截图过程中核对可见性，避免只测到独立的 capture-hide 命令。
    await page.evaluate(() => {
      (window as any).captureStates = [];
      new MutationObserver(() => {
        if (getComputedStyle(document.querySelector("#value")!).visibility === "hidden") (window as any).captureStates.push({
          ordinary: getComputedStyle(document.querySelector("#ordinary")!).visibility,
          amount: getComputedStyle(document.querySelector("#amount")!).visibility,
          array: getComputedStyle(document.querySelector("#array-value")!).visibility,
        });
      }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["style"] });
    });
    const task = fixture.task("read", tabId, { origin, limit: 200_000, selectors, screenshot: true });
    await waitCondition(() => fixture.results.has(task.taskId));
    const output = fixture.results.get(task.taskId)!;
    assert.equal(output.ok, true, JSON.stringify(output));
    assert.ok(!/object-private|array-private|text-private|sample/.test(JSON.stringify({ text: output.result?.text, data: output.result?.data })));
    assert.deepEqual(output.result?.data, raw.data);
    assert.ok(output.result?.screenshot);
    const states = await page.evaluate(() => (window as any).captureStates);
    assert.ok(states.length > 0);
    for (const state of states) assert.deepEqual(state, { ordinary: "visible", amount: "visible", array: "hidden" });
    if (process.env.OMEM_ARTIFACTS) {
      const directory = join(process.env.OMEM_ARTIFACTS, "T7"); await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "网页读取截图-普通配置可见-凭据子值隐藏.png"), Buffer.from(output.result!.screenshot as string, "base64"));
    }
    const extracted = fixture.task("act", tabId, { origin, steps: [{ id: "extract", action: "extract", extract: selectors }] });
    await waitCondition(() => fixture.results.has(extracted.taskId));
    assert.deepEqual(fixture.results.get(extracted.taskId)!.result?.steps, [{ id: "extract", ok: true, data: raw.data }]);
  } finally { await page.close(); await ext.close(); await fixture.close(); }
};
