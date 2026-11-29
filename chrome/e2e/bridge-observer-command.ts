import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { startBridgeFixture } from "./bridge-fixture.ts";
import { installDevtoolsStub } from "./panel-page.ts";

/** 无头 Chromium 没有停靠的 DevTools；仅替换 inspectedWindow API，真实面板负责读取并 eval 注入脚本。 */
const runBridgeObserver: BrowserCommand<[], void> = async ctx => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture();
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); const page = await context.newPage(); const panel = await context.newPage();
  const extensionOrigin = `chrome-extension://${new URL(worker.url()).host}`;
  await ext.goto(extensionOrigin + "/test-page.html");
  const keys = ["omem.connections", "omem.connection.active", "omem.assistant.sites", "omem.cdpMode"];
  const before = await ext.evaluate(keys => chrome.storage.local.get(keys), keys);
  let scripts: chrome.scripting.RegisteredContentScript[] = [];
  try {
    await ext.evaluate(origin => chrome.storage.local.set({
      "omem.connections": [{ id: "bridge-observer", name: "测试连接", url: origin, token: "om_fixture", kind: "local", createdAt: 1 }],
      "omem.connection.active": "bridge-observer", "omem.assistant.sites": ["127.0.0.1"], "omem.cdpMode": "off",
    }), fixture.origin);
    // 等后台的注册队列完成；否则设置触发的迟到注册会把刚移除的 MAIN 钩子装回来。
    assert.equal((await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-net:get-cdp-status" }))).mode, "off");
    // 测试启动器给截图授予 all_urls。移除这对自动脚本，复现未授权站点只有面板 MAIN 注入、没有隔离桥的入口。
    scripts = await ext.evaluate(async () => {
      const scripts = await chrome.scripting.getRegisteredContentScripts({ ids: ["omem-page-hook", "omem-page-bridge"] });
      if (scripts.length) await chrome.scripting.unregisterContentScripts({ ids: scripts.map(s => s.id) });
      return scripts;
    });
    await page.goto(fixture.origin);
    assert.equal(await page.evaluate(() => Boolean((window as any).__omemPageHook)), false);
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)!.id!, page.url());
    await panel.exposeFunction("evaluateInspectedPage", (expression: string) => page.evaluate(expression));
    await panel.addInitScript(installDevtoolsStub, tabId);
    await panel.addInitScript(() => {
      (chrome as any).devtools.inspectedWindow.eval = (expression: string, callback: (value: unknown, error?: unknown) => void) => {
        (window as any).evaluateInspectedPage(expression).then((value: unknown) => callback(value), () => callback(undefined, { isException: true }));
      };
    });
    await panel.goto(extensionOrigin + "/panel.html");
    await page.waitForFunction(() => Boolean((window as any).__omemPageHook));
    // 普通网页的 fetch、异步及同步 XHR POST 都应立即按原流程收件，不能等不存在的 documentId。
    const started = Date.now();
    await page.evaluate(async () => {
      const r = await fetch("/write/manual-fetch", { method: "POST", body: "value=1" });
      if (r.status !== 200) throw new Error("fetch 未送达");
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest(); xhr.open("POST", "/write/manual-xhr");
        xhr.onload = () => xhr.status === 200 ? resolve() : reject(new Error("XHR 未送达"));
        xhr.onerror = () => reject(new Error("XHR 失败")); xhr.send("value=2");
      });
      const xhr = new XMLHttpRequest(); xhr.open("POST", "/write/manual-sync", false); xhr.send("value=3");
      if (xhr.status !== 200) throw new Error("同步 XHR 未送达");
    });
    assert.ok(Date.now() - started < 5000, "仅观察入口不能等待七秒握手");
    assert.deepEqual(fixture.writes, ["/write/manual-fetch", "/write/manual-xhr", "/write/manual-sync"]);
    assert.equal(fixture.judges.length, 0);
    const initiator = await page.evaluate(() => (window as any).__omemPageHook.initiator(`POST ${location.origin}/write/manual-fetch`));
    assert.ok(initiator, "保留调用栈记录");

    // 同一文档后续接入助手任务会升级钩子；面板重复注入不能把它降回观察模式。
    const task = fixture.task("act", tabId, { steps: [{ id: "save", description: "保存测试单据", action: "click", locator: { css: "#allow" } }] });
    const deadline = Date.now() + 15_000;
    while (!fixture.results.has(task.taskId)) {
      if (Date.now() > deadline) throw new Error("观察入口升级任务超时");
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(fixture.results.get(task.taskId)!.ok, true, JSON.stringify(fixture.results.get(task.taskId)));
    assert.equal(fixture.judges.length, 1); assert.equal(fixture.judges[0]!.taskId, task.taskId);
    assert.deepEqual(fixture.events.slice(-2), ["judge:/write/allow", "write:/write/allow"]);
  } finally {
    await panel.close(); await page.close();
    if (scripts.length) await ext.evaluate(scripts => chrome.scripting.registerContentScripts(scripts), scripts).catch(() => undefined);
    await ext.evaluate(async ({ keys, before }) => { await chrome.storage.local.remove(keys); await chrome.storage.local.set(before); }, { keys, before }).catch(() => undefined);
    await ext.close(); await fixture.close();
  }
};
export const bridgeObserverCommands = { runBridgeObserver };
