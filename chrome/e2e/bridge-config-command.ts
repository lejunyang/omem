import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { startBridgeFixture } from "./bridge-fixture.ts";
import { waitCondition } from "./wait-condition.ts";

/** 高亮节点里的敏感子值必须继承父字段遮盖，普通缩进配置在实际截图期间保持可见。 */
export const runBridgeConfig: BrowserCommand<[layout?: "contents" | "lines"], void> = async (ctx, layout) => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture();
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); const page = await context.newPage();
  const origin = "http://project-a.test";
  // 每行的可见行号只从正文视图排除，JSON 父值横跨多个独立高亮节点。
  const numberedLines = [
    '{', '  "credential": {',
    '    "user": <span id="numbered-user">"highlight-user-private"</span>,',
    '    "value": <span id="numbered-value">"highlight-object-private"</span>',
    '  },', '  "items": [{', '    "credential": [',
    '      {"value": <span id="numbered-array-value">"highlight-array-private"</span>}',
    '    ],', '    "amount": <span id="numbered-amount">13</span>', '  }]', '}'
  ];
  const numberedConfig = layout === "lines" ? `<pre id="numbered">${numberedLines.map((line, i) => `<span class="code-line"><i aria-hidden="true">${i + 1}</i>${line}</span>`).join("\n")}</pre>` : "";
  const display = layout === "contents" ? "contents" : "block";
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await ext.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
    await page.route(origin + "/**", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><meta charset="utf-8">
      <style>.code-line { position: relative; display: block; padding-left: 40px; } .code-line > i { position: absolute; left: 0; width: 30px; text-align: right; font-style: normal; }</style>
      <h1>项目 A 配置</h1><div id="layout" style="display: ${display}"><div style="display: ${display}">
      <pre id="ordinary">{\n  "amount": 9,\n  "items": [1, 2]\n}</pre>
      <pre id="config">{\n  "credential": <span id="credential">{"user":"sample","value":<span id="value">"object-private"</span>}</span>,
      "items": [{"credential": <span id="array">[<span id="array-value">{"value":"array-private"}</span>]</span>,"amount":<span id="amount">7</span>}]
      }</pre><p>普通说明仍可读</p><p>pwd=<span id="plain-value">text-private</span></p>
      <div style="display: none"><pre>hidden-config-private</pre></div>
      <div style="display: contents; visibility: hidden"><pre>invisible-config-private</pre></div>
      <div style="display: contents" hidden><pre>{"credential":<span id="hidden-value">{"value":"hidden-attribute-private"}</span>,"amount":11}</pre></div>
      <div style="display: contents" aria-hidden="true"><pre>{"credential":<span id="aria-value">[{"value":"aria-hidden-private"}]</span>,"amount":12}</pre></div>${numberedConfig}</div></div>` }));
    await ext.evaluate(url => chrome.storage.local.set({
      "omem.connections": [{ id: "bridge-config", name: "测试连接", url, token: "om_fixture", kind: "local", createdAt: 1 }],
      "omem.connection.active": "bridge-config", "omem.assistant.sites": ["project-a.test"], "omem.cdpMode": "off"
    }), fixture.origin);
    await waitCondition(() => ext.evaluate(async () => (await chrome.runtime.sendMessage({ type: "omem-bridge:state" })).state.connected));
    await page.goto(origin + "/page");
    if (layout === "contents") assert.equal(await page.locator("#layout").evaluate(el => el.getClientRects().length), 0);
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)!.id!, page.url());
    const selectors = { parent: "#credential", value: "#value", array: "#array", arrayValue: "#array-value", amount: "#amount", config: "#config", ordinary: "#ordinary", plain: "#plain-value",
      ...(layout === "lines" && { numbered: "#numbered", numberedValue: "#numbered-value", numberedAmount: "#numbered-amount" }) };
    const invoke = (command: unknown) => ext.evaluate(async ({ tabId, command, origin }) => {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["inject/dom-actuator.js"] });
      const [reply] = await chrome.scripting.executeScript({ target: { tabId }, func: (c, origin) =>
        (globalThis as any).__omemActuator(c, ["project-a.test"], origin + "/page", Date.now() + 15_000), args: [command, origin] });
      return reply!.result;
    }, { tabId, command, origin });
    const raw = await invoke({ kind: "read", start: 0, limit: 200_000, selectors });
    assert.equal(raw.ok, true);
    assert.deepEqual(JSON.parse(raw.data.ordinary[0]), { amount: 9, items: [1, 2] }, "可见普通配置选择器应保留文本");
    assert.ok(!/hidden-config-private|invisible-config-private|hidden-attribute-private|aria-hidden-private/.test(raw.text));
    assert.ok(!/object-private|array-private|text-private|sample/.test(JSON.stringify(raw)));
    assert.deepEqual(raw.data.amount, ["7"]);
    assert.deepEqual(JSON.parse(raw.data.config[0]), { credential: "[REDACTED]", items: [{ credential: "[REDACTED]", amount: 7 }] });
    if (layout === "lines") {
      assert.ok(!/highlight-(?:user|object|array)-private/.test(JSON.stringify(raw)), "正文及块内选择遮盖完整跨行父值");
      assert.deepEqual(JSON.parse(raw.data.numbered[0]), { credential: "[REDACTED]", items: [{ credential: "[REDACTED]", amount: 13 }] });
      assert.deepEqual(raw.data.numberedAmount, ["13"]);
    }
    const capturedIds = ["ordinary", "value", "array-value", "hidden-value", "aria-value"];
    if (layout === "lines") capturedIds.push("numbered-user", "numbered-value", "numbered-array-value", "numbered-amount");
    const regions = await Promise.all(capturedIds.map(async id => {
      assert.equal(await page.locator("#" + id).isVisible(), true, `${id} 在原页实际渲染`);
      return { id, ...((await page.locator("#" + id).boundingBox())!) };
    }));
    const before = await page.screenshot();
    // 解码实际交回的 PNG，核对敏感原值所在区域无文字像素，普通配置区域完全不变。
    const pixels = (png: string) => ext.evaluate(async ({ png, regions }) => {
      const image = await createImageBitmap(await (await fetch("data:image/png;base64," + png)).blob());
      const canvas = new OffscreenCanvas(image.width, image.height); const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      const scale = image.width / 1280;
      const result = regions.map(({ id, x, y, width, height }) => {
        const data = context.getImageData(Math.floor(x * scale), Math.floor(y * scale), Math.ceil(width * scale), Math.ceil(height * scale)).data;
        let ink = 0; let hash = 2166136261;
        for (let i = 0; i < data.length; i++) {
          hash = Math.imul(hash ^ data[i]!, 16777619) >>> 0;
          if (i % 4 === 0 && Math.min(data[i]!, data[i + 1]!, data[i + 2]!) < 240) ink++;
        }
        return { id, ink, hash };
      });
      image.close(); return result;
    }, { png, regions });
    const beforePixels = await pixels(before.toString("base64"));
    for (const region of beforePixels) assert.ok(region.ink > 0, `${region.id} 的原截图含文字`);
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
          hidden: getComputedStyle(document.querySelector("#hidden-value")!).visibility,
          aria: getComputedStyle(document.querySelector("#aria-value")!).visibility,
        });
      }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["style"] });
    });
    const task = fixture.task("read", tabId, { origin, limit: 200_000, selectors, screenshot: true });
    await waitCondition(() => fixture.results.has(task.taskId));
    const output = fixture.results.get(task.taskId)!;
    if (process.env.OMEM_ARTIFACTS && output.result?.screenshot) {
      const directory = join(process.env.OMEM_ARTIFACTS, "T7"); await mkdir(directory, { recursive: true });
      await writeFile(join(directory, `属性过滤配置-${layout ?? "block"}-截图前.png`), before);
      await writeFile(join(directory, `网页读取截图-${layout ?? "block"}-普通配置可见-凭据子值隐藏.png`), Buffer.from(output.result.screenshot as string, "base64"));
      await writeFile(join(directory, `普通配置-${layout ?? "block"}-截图前.png`), ordinaryBefore);
    }
    assert.equal(output.ok, true, JSON.stringify(output));
    assert.ok(!/object-private|array-private|text-private|sample|highlight-user-private/.test(JSON.stringify({ text: output.result?.text, data: output.result?.data })));
    assert.deepEqual(output.result?.data, raw.data);
    assert.ok(output.result?.screenshot);
    const afterPixels = await pixels(output.result.screenshot as string);
    if (process.env.OMEM_ARTIFACTS) await writeFile(join(process.env.OMEM_ARTIFACTS, "T7", `配置截图-${layout ?? "block"}-像素核对.json`), JSON.stringify({ before: beforePixels, after: afterPixels }, null, 2));
    assert.deepEqual(afterPixels[0], beforePixels[0], "实际 browser_read 截图保留普通配置像素");
    for (const [i, region] of afterPixels.entries()) {
      if (region.id === "ordinary" || region.id === "numbered-amount") assert.deepEqual(region, beforePixels[i], `实际 browser_read 截图保留 ${region.id} 普通字段像素`);
      else assert.equal(region.ink, 0, `实际 browser_read 截图遮盖 ${region.id} 原值`);
    }
    const states = await page.evaluate(() => (window as any).captureStates);
    assert.ok(states.length > 0);
    for (const state of states) assert.deepEqual(state, { ordinary: "visible", amount: "visible", array: "hidden", hidden: "hidden", aria: "hidden" });
    for (const id of ["credential", "value", "array", "array-value", "plain-value", "hidden-value", "aria-value"]) assert.equal(await page.locator("#" + id).isVisible(), true, "browser_read 截图后恢复原节点");
    for (const id of capturedIds) assert.equal(await page.locator("#" + id).isVisible(), true, "带行号配置与普通字段截图后恢复");
    assert.deepEqual(await page.screenshot(), before, "截图后页面像素与原页一致");
    const extracted = fixture.task("act", tabId, { origin, steps: [{ id: "extract", action: "extract", extract: selectors }] });
    await waitCondition(() => fixture.results.has(extracted.taskId));
    assert.deepEqual(fixture.results.get(extracted.taskId)!.result?.steps, [{ id: "extract", ok: true, data: raw.data }]);
  } finally { await page.close(); await ext.close(); await fixture.close(); }
};
