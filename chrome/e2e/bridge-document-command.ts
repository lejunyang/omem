import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { startBridgeFixture } from "./bridge-fixture.ts";

const runBridgeDocumentChange: BrowserCommand<["response" | "unknown" | "concurrent"], void> = async (ctx, outcome) => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture({ writeDelayMs: outcome === "unknown" ? 6000 : 1500, concurrentWrites: outcome === "concurrent" });
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); const page = await context.newPage();
  await ext.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
  const keys = ["omem.connections", "omem.connection.active", "omem.assistant.sites", "omem.cdpMode"];
  const before = await ext.evaluate(keys => chrome.storage.local.get(keys), keys);
  await worker.evaluate(origin => {
    const target = globalThis as any; target.documentNetworkEvents = [];
    const capture = (type: string) => (d: any) => {
      if (d.url === origin + "/write/pending") target.documentNetworkEvents.push({ type, requestId: d.requestId, documentId: d.documentId,
        frameId: d.frameId, method: d.method, status: d.statusCode, error: d.error });
    };
    target.documentNetworkCapture = { sent: capture("sent"), headers: capture("headers"), error: capture("error") };
    const filter = { urls: [origin + "/*"] };
    chrome.webRequest.onSendHeaders.addListener(target.documentNetworkCapture.sent, filter);
    chrome.webRequest.onHeadersReceived.addListener(target.documentNetworkCapture.headers, filter);
    chrome.webRequest.onErrorOccurred.addListener(target.documentNetworkCapture.error, filter);
  }, fixture.origin);
  const until = async (check: () => boolean) => {
    const deadline = Date.now() + 10_000;
    while (!check()) { if (Date.now() > deadline) throw new Error("等待文档离开用例超时"); await new Promise(r => setTimeout(r, 25)); }
  };
  try {
    await ext.evaluate(origin => chrome.storage.local.set({
      "omem.connections": [{ id: "bridge-document", name: "测试连接", url: origin, token: "om_fixture", kind: "local", createdAt: 1 }],
      "omem.connection.active": "bridge-document", "omem.assistant.sites": ["127.0.0.1"], "omem.cdpMode": "off",
    }), fixture.origin);
    await page.goto(fixture.origin);
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)!.id!, page.url());
    if (outcome === "concurrent") {
      for (const [op, extra] of [["state", {}], ["change", { mutation: { kind: "sets", ids: ["bridge-mock"] } }],
        ...["SaveOrder", "SaveNote"].map(id => ["change", { mutation: { kind: "override", setId: "bridge-mock", id, value: "patched" } }])] as const) {
        const reply = await ext.evaluate(m => chrome.runtime.sendMessage(m), { type: "omem-mock:command", tabId, op, ...extra });
        assert.equal(reply.ok, true, JSON.stringify(reply));
      }
    }
    await page.evaluate(concurrent => {
      (window as any).allowed = 0;
      document.addEventListener("omem:gate-reply", e => { if (JSON.parse((e as CustomEvent).detail).ok) (window as any).allowed++; });
      const button = document.createElement("button"); button.id = "save-return"; button.textContent = "保存并返回";
      button.onclick = () => {
        // 正常网页只用 fetch：POST 保活，收到站点的保存状态后返回列表，原 POST 的响应头仍在路上。
        for (const operationName of concurrent ? ["SaveOrder", "SaveNote"] : ["SaveOrder"]) {
          void fetch("/write/pending", { method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ operationName, value: 1 }) }).catch(() => undefined);
        }
        const check = async () => {
          const status = await (await fetch("/save-status")).json();
          if (status.saved) location.assign("/list"); else setTimeout(() => { void check(); }, 50);
        };
        void check();
      };
      document.body.append(button);
    }, outcome === "concurrent");
    const started = Date.now();
    const task = fixture.task("act", tabId, { steps: [
      { id: "save", description: "保存并返回列表", action: "click", locator: { css: "#save-return" } },
      { id: "list", description: "读取返回的列表", action: "extract", extract: { text: "#text" } },
    ] }, 20_000);
    await until(() => [...fixture.asks.values()].filter(a => a.input.taskId === task.taskId).length === (outcome === "concurrent" ? 2 : 1));
    for (const [askId, ask] of fixture.asks) if (ask.input.taskId === task.taskId) {
      assert.equal((await ext.evaluate(askId => chrome.runtime.sendMessage({ type: "omem-bridge:answer", askId, approved: true, choice: 0 }), askId)).ok, true);
    }
    if (outcome === "concurrent") {
      await page.waitForFunction(() => (window as any).allowed === 2);
      assert.deepEqual(fixture.writes, [], "两笔批准时都仍在 Mock 延迟中");
    }
    await page.waitForURL(fixture.origin + "/list");
    assert.deepEqual(fixture.writes, ["/write/pending"]);
    await until(() => fixture.results.has(task.taskId));
    const result = fixture.results.get(task.taskId)!;
    const network = await worker.evaluate(() => (globalThis as any).documentNetworkEvents);
    assert.ok(Date.now() - started < 10_000, "旧文档离开后不能一直等到 20 秒任务超时");
    if (outcome === "response") {
      assert.equal(result.ok, true, JSON.stringify({ result, network }));
      assert.deepEqual(result.result?.steps, [{ id: "save", ok: true }, { id: "list", ok: true, data: { text: ["订单列表"] } }]);
      assert.equal((result.result?.requests as any[])[0].status, 200);
      assert.equal((result.result?.requests as any[])[0].source, "webRequest");
    } else if (outcome === "concurrent") {
      assert.equal(result.ok, false, JSON.stringify({ result, network }));
      assert.match(result.error!, /未发出/);
      const receipts = result.result?.requests as any[];
      assert.equal(receipts.length, 2, JSON.stringify(result));
      assert.equal(receipts.filter(r => r.source === "webRequest" && r.status === 200).length, 1);
      assert.equal(receipts.filter(r => r.source === "gate" && r.outcome === "not_sent").length, 1);
      assert.ok(!JSON.stringify(result).includes("已发出、结果未知"), JSON.stringify(result));
      assert.deepEqual(result.result?.steps, [], "写请求未发送或结果未知时，当前保存步骤不能记成功");
      await new Promise(r => setTimeout(r, 6500));
      assert.deepEqual(fixture.writeBodies, [{ operationName: "SaveOrder", value: 1 }]);
    } else {
      assert.equal(result.ok, false, JSON.stringify({ result, network })); assert.match(result.error!, /已发出、结果未知/, JSON.stringify(network));
      assert.deepEqual(result.result?.steps, [], "写请求未发送或结果未知时，当前保存步骤不能记成功");
      assert.equal((result.result?.requests as any[])[0].outcome, "unknown");
    }
    assert.equal(fixture.writeResults[0]!.taskIds.includes(task.taskId), false);
  } finally {
    await worker.evaluate(() => {
      const target = globalThis as any; const capture = target.documentNetworkCapture;
      chrome.webRequest.onSendHeaders.removeListener(capture.sent); chrome.webRequest.onHeadersReceived.removeListener(capture.headers);
      chrome.webRequest.onErrorOccurred.removeListener(capture.error);
    }).catch(() => undefined);
    await ext.evaluate(async ({ keys, before }) => { await chrome.storage.local.remove(keys); await chrome.storage.local.set(before); }, { keys, before }).catch(() => undefined);
    await page.close(); await ext.close(); await fixture.close();
  }
};
export const bridgeDocumentCommands = { runBridgeDocumentChange };
