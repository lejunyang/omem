import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import type { ActuatorStep, BrowserResult } from "../src/shared/bridge-protocol.ts";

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
export const actuatorUploadCommands = { runActuatorUpload };
