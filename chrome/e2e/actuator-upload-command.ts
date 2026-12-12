import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import type { ActuatorStep, BrowserResult } from "../src/shared/bridge/bridge-protocol.ts";
import { startBridgeFixture } from "./bridge-fixture.ts";
import { waitCondition } from "./wait-condition.ts";

const html = `<!doctype html><meta charset="utf-8"><input id="file" type="file"><div id="drop" style="width:100px;height:80px">拖放文件</div>
<button id="choose">临时选择框</button><button id="picker">showPicker</button><output id="file-result"></output><output id="drop-result"></output><output id="chooser-result"></output>
<iframe sandbox src="https://shop.example.test/sandbox"></iframe>
<script>
async function show(file,id){const reader=new FileReader();reader.onload=()=>document.querySelector('#'+id).textContent=JSON.stringify({name:file.name,size:file.size,prefix:String(reader.result).slice(0,6)});reader.readAsText(file)}
document.querySelector('#file').onchange=e=>show(e.target.files[0],'file-result');
document.querySelector('#drop').ondragover=e=>e.preventDefault();document.querySelector('#drop').ondrop=e=>show(e.dataTransfer.files[0],'drop-result');
for(const id of ['choose','picker'])document.querySelector('#'+id).onclick=()=>{const input=document.createElement('input');input.type='file';input.accept='.txt';input.onchange=()=>show(input.files[0],'chooser-result');id==='picker'?input.showPicker():input.click();};
</script>`;
const runActuatorUpload: BrowserCommand<[], void> = async ctx => {
  const { context } = ctx as unknown as { context: BrowserContext };
  // 临时测试入口使用同一服务和注入构建，省去生产代码中的测试开关。
  await build({ root: fileURLToPath(new URL("..", import.meta.url)), configFile: false, logLevel: "warn", build: { outDir: "dist/e2e", emptyOutDir: false,
    lib: { entry: "e2e/actuator-upload-helper.ts", formats: ["iife"], name: "uploadTest", fileName: () => "actuator-upload-helper.js" } } });
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); const page = await context.newPage();
  await context.route("https://shop.example.test/**", route => route.fulfill({ contentType: "text/html", body: route.request().url().endsWith("/sandbox") ? '<input id="sandbox-input"><input id="sandbox-file" type="file">' : html }));
  try {
    await ext.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
    await ext.evaluate(() => chrome.storage.local.set({ "omem.assistant.sites": ["shop.example.test"], "omem.cdpMode": "off" }));
    await page.goto("https://shop.example.test/upload");
    const tabId = await ext.evaluate(async () => (await chrome.tabs.query({})).find(t => t.url === "https://shop.example.test/upload")!.id!);
    await ext.addScriptTag({ url: `chrome-extension://${new URL(worker.url()).host}/e2e/actuator-upload-helper.js` });
    const act = (steps: ActuatorStep[]) => ext.evaluate(async ({ tabId, steps }) =>
      (globalThis as typeof globalThis & { __omemUploadTest: (id: number, steps: ActuatorStep[]) => Promise<BrowserResult> }).__omemUploadTest(tabId, steps), { tabId, steps });
    const sandbox = page.frames().find(frame => frame.url() === "https://shop.example.test/sandbox")!;
    const mainResult = await ext.evaluate(async tabId => {
      const frames = await chrome.webNavigation.getAllFrames({ tabId });
      const frameId = frames!.find(f => f.url.endsWith("/sandbox"))!.frameId;
      const [reply] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, world: "MAIN", func: () => 42 });
      return reply!.result;
    }, tabId);
    assert.equal(mainResult, null, "夹具必须禁用 sandbox MAIN world 的脚本");
    const inSandbox = await act([{ id: "sandbox-fill", action: "fill", locator: { css: "#sandbox-input" }, value: "sandbox-value" },
      { id: "sandbox-upload", action: "upload", locator: { css: "#sandbox-file" }, files: [{ ref: "fixture:sample", name: "sandbox.txt" }] }]);
    assert.equal(inSandbox.ok, true, JSON.stringify(inSandbox));
    assert.equal(await sandbox.locator("#sandbox-input").inputValue(), "sandbox-value");
    assert.deepEqual(await sandbox.locator("#sandbox-file").evaluate(el => {
      const file = (el as HTMLInputElement).files![0]!; return { name: file.name, size: file.size };
    }), { name: "sandbox.txt", size: 19 });
    for (const [target, output] of [["file", "file-result"], ["drop", "drop-result"]]) {
      const result = await act([{ id: target!, action: "upload", locator: { css: "#" + target }, files: [{ ref: "fixture:sample", name: "sample.txt" }] }]);
      assert.equal(result.ok, true, JSON.stringify(result));
      await page.locator("#" + output).filter({ hasText: "sample" }).waitFor();
      assert.deepEqual(JSON.parse((await page.locator("#" + output).textContent())!), { name: "sample.txt", size: 19, prefix: "sample" });
    }
    for (const trigger of ["choose", "picker"]) {
      await page.locator("#chooser-result").evaluate(el => el.textContent = "");
      const result = await act([{ id: trigger, action: "click", locator: { css: "#" + trigger } }, { id: "upload", action: "upload", files: [{ ref: "fixture:sample", name: "chosen.txt" }] }]);
      assert.equal(result.ok, true, JSON.stringify(result));
      const steps = result.result!.steps as { fileChooser?: { id: string; multiple: boolean; accept: string }; message?: string }[];
      assert.equal(steps[0]!.fileChooser!.accept, ".txt"); assert.match(steps[0]!.message!, /页面想打开文件选择框/);
      await page.locator("#chooser-result").filter({ hasText: "chosen.txt" }).waitFor();
      assert.deepEqual(JSON.parse((await page.locator("#chooser-result").textContent())!), { name: "chosen.txt", size: 19, prefix: "sample" });
    }
  } finally { await page.close(); await ext.close(); }
};
export type ChooserCleanupScenario = "switch" | "open" | "failure" | "stop";
/** 从扩展派单入口跨两页监视选择框，收尾后用真实用户点击核对原生选择框恢复。 */
const runChooserCleanup: BrowserCommand<[kind: "act" | "replay", mode: ChooserCleanupScenario], void> = async (ctx, kind, mode) => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture();
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); const first = await context.newPage(); const second = await context.newPage();
  const origin = "https://shop.example.test";
  await context.route(origin + "/**", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><meta charset="utf-8">
    <h1>文件选择框清理</h1><input id="file" type="file"><button id="choose" onclick="document.querySelector('#file').click()">选择文件</button>
    <script>window.nativeClick=HTMLInputElement.prototype.click;window.nativePicker=HTMLInputElement.prototype.showPicker;</script>` }));
  try {
    await ext.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
    await ext.evaluate(url => chrome.storage.local.set({
      "omem.connections": [{ id: "chooser-cleanup", kind: "local", name: "测试连接", url, token: "om_fixture", createdAt: 1 }],
      "omem.connection.active": "chooser-cleanup", "omem.assistant.sites": ["shop.example.test"], "omem.cdpMode": "off"
    }), fixture.origin);
    await first.goto(origin + "/first"); await second.goto(origin + "/second");
    await waitCondition(() => fixture.hellos.length > 0);
    const ids = await ext.evaluate(async () => {
      const tabs = await chrome.tabs.query({});
      return ["first", "second"].map(path => tabs.find(tab => tab.url === `https://shop.example.test/${path}`)!.id!);
    });
    const steps: ActuatorStep[] = [{ id: "first", action: "click", locator: { css: "#choose" }, timeoutMs: 60_000 }];
    if (mode === "open") steps.push({ id: "open", action: "open_tab", value: origin + "/opened" });
    else {
      steps.push({ id: "second", action: "click", tab: { tabId: ids[1]! }, locator: { css: "#choose" }, timeoutMs: 60_000 });
      if (mode === "failure") steps.push({ id: "fail", action: "click", locator: { css: "#absent" }, timeoutMs: 200 });
      if (mode === "stop") steps.push({ id: "wait", action: "wait_for", locator: { css: "#absent" }, timeoutMs: 60_000 });
    }
    const task = fixture.task(kind, ids[0], { origin, steps, ...(kind === "replay" && { site: "shop.example.test", from: "first", startStep: 1, totalSteps: steps.length }) }, 90_000);
    if (kind === "replay") task.skill = "chooser-cleanup";
    if (mode === "stop") {
      await waitCondition(() => ext.evaluate(async taskId => (await chrome.runtime.sendMessage({ type: "omem-bridge:state" })).state.tasks
        .some((task: { taskId: string; index: number }) => task.taskId === taskId && task.index === 2), task.taskId));
      const stopped = await ext.evaluate(taskId => chrome.runtime.sendMessage({ type: "omem-bridge:control", taskId, action: "stop" }), task.taskId);
      assert.equal(stopped.ok, true, JSON.stringify(stopped));
    }
    await waitCondition(() => fixture.results.has(task.taskId));
    const result = fixture.results.get(task.taskId)!;
    assert.equal(result.ok, mode === "switch" || mode === "open", JSON.stringify(result));
    const results = result.result!.steps as { id: string; fileChooser?: { id: string } }[];
    assert.ok(results.find(step => step.id === "first")?.fileChooser, "任务在原页实际捕获过选择框");
    if (mode !== "open") assert.ok(results.find(step => step.id === "second")?.fileChooser, "任务在第二页实际捕获过选择框");
    for (const page of mode === "open" ? [first] : [first, second]) {
      assert.deepEqual(await page.evaluate(() => {
        const saved = window as typeof window & { nativeClick: unknown; nativePicker: unknown };
        return [HTMLInputElement.prototype.click === saved.nativeClick, HTMLInputElement.prototype.showPicker === saved.nativePicker];
      }), [true, true], "任务收尾立即恢复 click 和 showPicker");
      await page.bringToFront();
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 5000 }),
        page.locator("#choose").click({ timeout: 5000 })
      ]);
      await chooser.setFiles([]);
    }
  } finally { await first.close(); await second.close(); await ext.close(); await fixture.close(); }
};
export const actuatorUploadCommands = { runActuatorUpload, runChooserCleanup };
