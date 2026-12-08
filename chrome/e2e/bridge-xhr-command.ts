import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext, Page } from "playwright";
import { waitCondition } from "./wait-condition.ts";
import { startBridgeFixture } from "./bridge-fixture.ts";

type Fixture = Awaited<ReturnType<typeof startBridgeFixture>>;

/**
 * 页面自己发起的上传在任务里不再被拒：三种发法各一次，文件内容真的到了服务端，判定拿到的正文只有文件摘要（名字、大小、类型）。
 * 文件是页面里现造的（DataTransfer / File），不碰本机文件。
 */
async function uploads(page: Page, fixture: Fixture, tabId: number) {
  const summary = "[文件 a.txt · 5 字节 · text/plain]";
  const run = async (label: string, setup: string) => {
    const writes = fixture.writes.length; const judges = fixture.judges.length;
    await page.evaluate(code => { document.querySelector<HTMLButtonElement>("#xhr")!.setAttribute("onclick", code); }, setup);
    const task = fixture.task("act", tabId, { steps: [{ id: label, description: label, action: "click", locator: { css: "#xhr" } }] });
    const result = await fixture.waitResult(task);
    assert.equal(result.ok, true, `${label}：${JSON.stringify(result)}`);
    await waitCondition(() => fixture.writes.length > writes);
    const judged = fixture.judges.slice(judges).find(j => new URL(j.url).pathname === "/write/allow")!;
    assert.ok(judged, `${label} 没经过判定`);
    const body = decodeURIComponent(String(judged.body).replace(/\+/g, " "));
    assert.ok(body.includes(summary), body);
    assert.equal(String(judged.body).includes("hello"), false, "判定不能拿到文件内容");
    assert.equal(judged.bodyTruncated, true);
    assert.match(String(fixture.writeBodies.at(-1)), /hello/, `${label}：文件内容没到服务端`);
  };
  const file = "new File(['hello'], 'a.txt', { type: 'text/plain' })";
  await run("xhr-upload", `const w = window; w.uploadEvents = []; const x = new XMLHttpRequest(); x.open('POST', '/write/allow');
    for (const name of ['loadstart', 'progress', 'load', 'loadend']) x.upload.addEventListener(name, ev => w.uploadEvents.push(name + ':' + ev.loaded + '/' + ev.total));
    const data = new FormData(); data.append('note', '报销'); data.append('file', ${file}); x.send(data);`);
  const events = await page.evaluate(() => (window as any).uploadEvents as string[]);
  assert.deepEqual(events.map(v => v.split(":")[0]), ["loadstart", "progress", "load", "loadend"]);
  const [loaded, total] = events[1]!.split(":")[1]!.split("/").map(Number);
  assert.ok(total! > 0 && loaded === total, JSON.stringify(events));
  await run("fetch-upload", `const data = new FormData(); data.append('note', '报销'); data.append('file', ${file}); fetch('/write/allow', { method: 'POST', body: data });`);
  // 带文件的原生表单：批准后原生提交，页面跳走；之后回到测试页
  await run("form-upload", `const f = document.createElement('form'); f.method = 'post'; f.action = '/write/allow'; f.enctype = 'multipart/form-data';
    const note = document.createElement('input'); note.name = 'note'; note.value = '报销'; f.append(note);
    const input = document.createElement('input'); input.type = 'file'; input.name = 'file'; const dt = new DataTransfer(); dt.items.add(${file}); input.files = dt.files; f.append(input);
    document.body.append(f); f.requestSubmit();`);
  await page.goto(fixture.origin);
}

const runBridgeXhr: BrowserCommand<["responses" | "unsupported" | "timeout" | "abort" | "upload"], void> = async (ctx, mode) => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture({ writeDelayMs: 250, holdWrites: mode === "timeout" });
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); const page = await context.newPage();
  await ext.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
  const keys = ["omem.connections", "omem.connection.active", "omem.assistant.sites", "omem.cdpMode"];
  const before = await ext.evaluate(keys => chrome.storage.local.get(keys), keys);
  try {
    await ext.evaluate(origin => chrome.storage.local.set({
      "omem.connections": [{ id: "bridge-xhr", name: "测试连接", url: origin, token: "om_fixture", kind: "local", createdAt: 1 }],
      "omem.connection.active": "bridge-xhr", "omem.assistant.sites": ["127.0.0.1"], "omem.cdpMode": "off",
    }), fixture.origin);
    await waitCondition(() => fixture.hellos.length > 0);
    await page.goto(fixture.origin);
    // XHR 实例必须在 MAIN world 的钩子安装之后创建。
    await page.waitForFunction(() => !!(window as any).__omemPageHook);
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)!.id!, page.url());
    if (mode === "upload") { await uploads(page, fixture, tabId); return; }
    const cases = mode === "responses" ? ["text", "json", "arraybuffer", "blob"]
      : mode === "unsupported" ? ["credentials", "mime", "document", "xml-body"] : [mode];
    for (const variant of cases) {
      await page.evaluate(variant => {
        const w = window as any; w.xhrResult = null; w.xhrEvents = [];
        // 响应类型复用实例；拒绝项各用新实例，避免前一个 upload 标记掩盖其他拒绝条件。
        const x: XMLHttpRequest = ["text", "json", "arraybuffer", "blob"].includes(variant)
          ? w.testXhr ??= new XMLHttpRequest() : new XMLHttpRequest();
        x.onreadystatechange = null;
        if (variant === "credentials") x.open("POST", "/write/allow", true, "example", "example");
        else x.open("POST", "/write/allow");
        x.withCredentials = true;
        document.cookie = "bridge_fixture=present; SameSite=Lax";
        x.timeout = variant === "timeout" ? 2000 : 0;
        x.responseType = ["text", "json", "arraybuffer", "blob", "document"].includes(variant) ? variant as XMLHttpRequestResponseType : "text";
        x.setRequestHeader("content-type", "application/json"); x.setRequestHeader("x-fixture", variant);
        if (variant === "mime") x.overrideMimeType("application/xml");
        x.onreadystatechange = () => {
          w.xhrEvents.push(`state:${x.readyState}`);
          if (x.readyState === 2) w.headerAtTwo = x.getResponseHeader("content-type");
          if (variant === "abort" && x.readyState === 2) x.abort();
        };
        for (const name of ["loadstart", "progress", "timeout", "abort", "error", "loadend"]) {
          (x as any)["on" + name] = () => w.xhrEvents.push(name);
        }
        x.onload = async () => {
          let text = "";
          if (x.responseType === "arraybuffer") text = new TextDecoder().decode(x.response);
          else if (x.responseType === "blob") text = await x.response.text();
          else if (x.responseType === "json") text = JSON.stringify(x.response);
          else text = x.responseText;
          let textError = "";
          if (x.responseType !== "text" && x.responseType !== "") { try { x.responseText; } catch (e) { textError = (e as Error).name; } }
          w.xhrResult = { status: x.status, url: x.responseURL, text, textError, headers: x.getAllResponseHeaders() };
        };
        document.querySelector<HTMLButtonElement>("#xhr")!.onclick = () => x.send(variant === "xml-body" ? document.implementation.createDocument(null, "value") : '{"value":2}');
      }, variant);
      const task = fixture.task("act", tabId, { steps: [{ id: "save", description: "XHR 保存测试单据", action: "click", locator: { css: "#xhr" } }] });
      if (mode === "timeout") await fixture.waitWrite("/write/allow");
      const result = await fixture.waitResult(task);
      if (mode === "responses") {
        assert.equal(result.ok, true, JSON.stringify(result));
        await page.waitForFunction(() => !!(window as any).xhrResult);
        const values = await page.evaluate(() => ({ result: (window as any).xhrResult, events: (window as any).xhrEvents, header: (window as any).headerAtTwo }));
        assert.equal(values.result.status, 200); assert.equal(values.result.url, fixture.origin + "/write/allow");
        assert.equal(JSON.parse(values.result.text).value, 1); assert.match(values.header, /application\/json/);
        assert.match(values.result.headers, /content-type: application\/json/);
        if (variant !== "text") assert.equal(values.result.textError, "InvalidStateError");
        assert.deepEqual(values.events.filter((v: string) => v.startsWith("state:")), ["state:2", "state:3", "state:4"]);
        assert.equal(values.events[0], "loadstart"); assert.ok(values.events.includes("progress")); assert.equal(values.events.at(-1), "loadend");
        assert.equal(fixture.writeHeaders.at(-1)?.["x-fixture"], variant);
        assert.match(fixture.writeHeaders.at(-1)?.cookie ?? "", /bridge_fixture=present/);
      } else {
        assert.equal(result.ok, false, JSON.stringify(result));
        if (mode === "unsupported") { assert.match(result.error!, /不支持.*请求未发送/); assert.deepEqual(fixture.writes, []); }
        else {
          await page.waitForFunction(event => (window as any).xhrEvents.includes(event), mode);
          assert.ok((await page.evaluate(() => (window as any).xhrEvents)).includes(mode));
          assert.equal(fixture.writes.length, 1);
        }
      }
    }
  } finally {
    await ext.evaluate(async ({ keys, before }) => { await chrome.storage.local.remove(keys); await chrome.storage.local.set(before); }, { keys, before }).catch(() => undefined);
    await page.close(); await ext.close(); await fixture.close();
  }
};
export const bridgeXhrCommands = { runBridgeXhr };
