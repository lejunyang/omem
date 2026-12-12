import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import type { ActuatorStep } from "../src/shared/bridge/bridge-protocol.ts";
import { startBridgeFixture } from "./bridge-fixture.ts";
import { waitCondition } from "./wait-condition.ts";

const html = `<!doctype html><meta charset="utf-8"><h1>执行器示例</h1>
<button id="disabled" disabled onclick="document.querySelector('#clicked').textContent='enabled'">暂不可用</button><div id="open"></div><div id="closed"></div><output id="clicked"></output>
<iframe src="https://shop.example.test/start"></iframe><iframe src="https://frame.example.test/frame"></iframe>
<iframe id="srcdoc" style="width:180px;height:80px" srcdoc="<button id=srcdoc-button>内联按钮</button><output>内联正文</output>"></iframe><iframe id="blank" style="width:180px;height:80px"></iframe>
<button id="hover">悬停菜单</button><button id="menu" hidden>菜单项</button><button id="down">按下菜单</button><p id="down-result" hidden>已展开</p>
<button id="double">双击</button><button id="right">右键</button><input id="check" type="checkbox">
<div id="pointer-source" style="display:inline-block;width:60px;height:60px;background:gray">指针起点</div><div id="pointer-end" style="display:inline-block;width:60px;height:60px;background:gray">指针终点</div><output id="pointer-result"></output>
<div id="html-source" draggable="true" style="display:inline-block;width:60px;height:60px;background:gray">拖放起点</div><div id="html-end" style="display:inline-block;width:60px;height:60px;background:gray">拖放终点</div><output id="html-result"></output>
<iframe src="https://shop.example.test/denied"></iframe>
<div id="scroll" style="height:50px;overflow:auto"><div style="height:300px">滚动内容</div></div>
<script>
document.querySelector('#hover').onpointerover=()=>document.querySelector('#menu').hidden=false;
document.querySelector('#menu').onclick=()=>document.querySelector('#clicked').textContent='menu';
document.querySelector('#down').onmousedown=()=>document.querySelector('#down-result').hidden=false;
document.querySelector('#double').ondblclick=e=>document.querySelector('#clicked').textContent='double:'+e.detail;
document.querySelector('#right').oncontextmenu=e=>{e.preventDefault();document.querySelector('#clicked').textContent='right:'+e.button};
let dragging=false;document.querySelector('#pointer-source').onpointerdown=()=>dragging=true;
document.addEventListener('pointermove',e=>{if(dragging)document.querySelector('#pointer-result').textContent=e.clientX+','+e.clientY});
document.addEventListener('pointerup',()=>dragging=false);
document.querySelector('#html-source').ondragstart=e=>e.dataTransfer.setData('text/plain','drag-data');
document.querySelector('#html-end').ondragover=e=>e.preventDefault();document.querySelector('#html-end').ondrop=e=>document.querySelector('#html-result').textContent=e.dataTransfer.getData('text/plain');
setTimeout(()=>document.querySelector('#disabled').disabled=false,500);
window.roots={};for(const mode of ['open','closed']){const r=document.querySelector('#'+mode).attachShadow({mode});window.roots[mode]=r;r.innerHTML='<button id="inside">'+mode+'按钮</button><p>'+mode+'正文</p><p>token=shadow-secret</p>';r.querySelector('button').onclick=()=>document.querySelector('#clicked').textContent=mode;}
</script>`;
const frameHtml = `<!doctype html><meta charset="utf-8"><input aria-label="框架输入"><button onclick="document.querySelector('output').textContent='frame-click'">框架按钮</button><output></output><script>document.querySelector('input').oninput=e=>document.querySelector('output').textContent=e.target.value;</script>`;

const runActuatorReach: BrowserCommand<[], void> = async ctx => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture();
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); const page = await context.newPage();
  await context.route("https://shop.example.test/**", route => route.fulfill({ contentType: "text/html",
    ...(route.request().url().endsWith("/denied") && { headers: { "X-Frame-Options": "DENY" } }),
    body: /\/(frame|start)$/.test(route.request().url()) ? frameHtml : html }));
  await context.route("https://frame.example.test/**", route => route.fulfill({ contentType: "text/html", body: frameHtml }));
  try {
    await ext.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
    await ext.evaluate(async origin => chrome.storage.local.set({
      "omem.connections": [{ id: "actuator-test", name: "测试连接", url: origin, token: "om_fixture", kind: "local", createdAt: 1 }],
      "omem.connection.active": "actuator-test", "omem.assistant.sites": ["shop.example.test", "frame.example.test"], "omem.cdpMode": "off"
    }), fixture.origin);
    await page.goto("https://shop.example.test/page");
    const sameFrame = page.frames().find(f => f.url() === "https://shop.example.test/start")!;
    await sameFrame.evaluate(() => history.replaceState({}, "", "/frame"));
    assert.equal(await page.locator("iframe").first().getAttribute("src"), "https://shop.example.test/start");
    assert.equal(sameFrame.url(), "https://shop.example.test/frame");
    for (const id of ["srcdoc", "blank"]) {
      const handle = await page.locator("#" + id).elementHandle();
      const frame = (await handle!.contentFrame())!;
      await frame.evaluate(id => {
        document.body.innerHTML = '<button>匿名框架按钮</button><output>匿名框架正文</output>';
        document.querySelector("button")!.onclick = () => document.querySelector("output")!.textContent = id + "-click";
      }, id);
    }
    await waitCondition(() => fixture.hellos.length > 0);
    const tabId = await ext.evaluate(async () => (await chrome.tabs.query({})).find(t => t.url === "https://shop.example.test/page")!.id!);
    const act = async (steps: ActuatorStep[]) => {
      const result = await fixture.waitResult(fixture.task("act", tabId, { origin: "https://shop.example.test", steps }));
      assert.equal(result.ok, true, JSON.stringify(result)); return result;
    };
    await page.evaluate(() => {
      document.querySelector("#late")?.remove();
      setTimeout(() => { const b = document.createElement("button"); b.id = "late"; b.textContent = "稍后出现"; b.onclick = () => document.querySelector("#clicked")!.textContent = "late"; document.body.append(b); }, 1000);
    });
    await act([{ id: "late", action: "click", locator: { css: "#late" } }]);
    assert.equal(await page.locator("#clicked").textContent(), "late");
    await page.evaluate(() => { const button = document.querySelector<HTMLButtonElement>("#disabled")!; button.disabled = true; setTimeout(() => button.disabled = false, 500); });
    await act([{ id: "enabled", action: "click", locator: { css: "#disabled" } }]);
    assert.equal(await page.locator("#clicked").textContent(), "enabled");
    for (const mode of ["open", "closed"]) {
      await act([{ id: mode, action: "click", locator: { css: `#${mode} >>> #inside` } }]);
      assert.equal(await page.locator("#clicked").textContent(), mode);
    }
    const closedPoint = await page.evaluate(() => {
      const root = (window as unknown as { roots: { closed: ShadowRoot } }).roots.closed;
      const box = root.querySelector("button")!.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    });
    await act([{ id: "closed-point", action: "click", point: closedPoint }]);
    assert.equal(await page.locator("#clicked").textContent(), "closed");
    const ambiguous = await fixture.waitResult(fixture.task("act", tabId, { origin: "https://shop.example.test", steps: [{ id: "many", action: "fill", locator: { name: "框架输入" }, value: "wrong" }] }));
    assert.equal(ambiguous.result?.reason, "ambiguous", JSON.stringify(ambiguous));
    assert.equal((ambiguous.result?.candidates as { frame: string }[]).length, 2);
    // 同源和跨域使用不同名字，从真实任务入口进入各自的文档执行器。
    await page.frames()[1]!.locator("input").evaluate(el => el.setAttribute("aria-label", "同源输入"));
    await page.frames()[2]!.locator("input").evaluate(el => el.setAttribute("aria-label", "跨域输入"));
    await act([{ id: "same", action: "fill", locator: { name: "同源输入" }, value: "same" }, { id: "cross", action: "fill", locator: { name: "跨域输入" }, value: "cross" }]);
    assert.equal(await page.frames()[1]!.locator("output").textContent(), "same");
    assert.equal(await page.frames()[2]!.locator("output").textContent(), "cross");
    await act([{ id: "hover", action: "hover", locator: { css: "#hover" } }, { id: "menu", action: "click", locator: { css: "#menu" } }, { id: "down", action: "click", locator: { css: "#down" } }]);
    assert.equal(await page.locator("#clicked").textContent(), "menu"); assert.equal(await page.locator("#down-result").isVisible(), true);
    await act([{ id: "double", action: "double_click", locator: { css: "#double" } }]);
    assert.equal(await page.locator("#clicked").textContent(), "double:2");
    await act([{ id: "right", action: "right_click", locator: { css: "#right" } }]);
    assert.equal(await page.locator("#clicked").textContent(), "right:2");
    const box = await page.locator("#check").boundingBox();
    const point = { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
    const hit = await act([{ id: "coordinate", action: "click", point }]);
    assert.equal(await page.locator("#check").isChecked(), true);
    assert.equal((hit.result!.steps as { data: { hit: { role: string } } }[])[0]!.data.hit.role, "checkbox");
    const frameBox = await page.frames()[1]!.locator("button").boundingBox();
    await act([{ id: "frame-point", action: "click", point: { x: frameBox!.x + frameBox!.width / 2, y: frameBox!.y + frameBox!.height / 2 } }]);
    assert.equal(await page.frames()[1]!.locator("output").textContent(), "frame-click");
    await act([{ id: "pointer-drag", action: "drag", locator: { css: "#pointer-source" }, to: { locator: { css: "#pointer-end" } }, mode: "pointer" },
      { id: "html-drag", action: "drag", locator: { css: "#html-source" }, to: { locator: { css: "#html-end" } }, mode: "html5" }]);
    assert.match(await page.locator("#pointer-result").textContent() ?? "", /\d+,\d+/); assert.equal(await page.locator("#html-result").textContent(), "drag-data");
    await act([{ id: "scroll", action: "scroll", locator: { css: "#scroll" }, value: "bottom" }]);
    assert.equal(await page.locator("#scroll").evaluate(el => el.scrollTop), 250);
    // 保留框架正文的读取断言。
    await act([{ id: "restore-frame", action: "fill", locator: { name: "同源输入" }, value: "same" }]);
    for (const id of ["srcdoc", "blank"]) {
      await page.locator("#" + id).scrollIntoViewIfNeeded();
      const frame = (await (await page.locator("#" + id).elementHandle())!.contentFrame())!;
      const box = await frame.locator("button").boundingBox();
      await act([{ id: id + "-point", action: "click", point: { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 } }]);
      assert.equal(await frame.locator("output").textContent(), id + "-click");
    }
    const read = await fixture.waitResult(fixture.task("read", tabId, { origin: "https://shop.example.test", limit: 2000, selectors: { shadow: "#closed >>> p" } }));
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.match(String(read.result?.text), /open正文/); assert.match(String(read.result?.text), /closed正文/);
    assert.match(String(read.result?.text), /\[iframe <https:\/\/frame.example.test>\]/);
    assert.match(String(read.result?.text), /cross/); assert.doesNotMatch(JSON.stringify(read), /shadow-secret/);
    const screenshot = await fixture.waitResult(fixture.task("read", tabId, { origin: "https://shop.example.test", screenshot: true, limit: 2 }));
    assert.equal(screenshot.ok, true, JSON.stringify(screenshot));
    assert.equal(typeof screenshot.result?.screenshot, "string");
    const viewport = screenshot.result!.viewport as { width: number; height: number; devicePixelRatio: number };
    assert.ok(viewport.width > 0 && viewport.height > 0 && viewport.devicePixelRatio > 0);
    let start = 0; let combined = "";
    do {
      const result = await fixture.waitResult(fixture.task("read", tabId, { origin: "https://shop.example.test", start, limit: 117 }));
      assert.equal(result.ok, true, JSON.stringify(result)); combined += result.result?.text;
      start = result.result?.nextStart as number;
    } while (start !== undefined);
    assert.equal(combined, read.result?.text);
  } finally { await page.close(); await ext.close(); await fixture.close(); }
};
export const actuatorReachCommands = { runActuatorReach };
