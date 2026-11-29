import { coexistBridgeScenario } from "./bridge-coexist-scenario.ts";
import { extraBridgeScenarios } from "./bridge-extra-scenarios.ts";
import { bridgeWriteScenarios } from "./bridge-write-scenarios.ts";
import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext, Page } from "playwright";
import type { ActuatorStep, BrowserResult } from "../src/shared/bridge-protocol.ts";
import { startBridgeFixture } from "./bridge-fixture.ts";

async function until(check: () => boolean, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  while (!check()) { if (Date.now() > deadline) throw new Error("等待浏览器条件超时"); await new Promise(r => setTimeout(r, 50)); }
}
const runBridgeScenario: BrowserCommand<[], Record<string, unknown>> = async commandContext => {
  const { context } = commandContext as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture();
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const extension = new URL(worker.url()).host;
  const ext = await context.newPage(); const page = await context.newPage();
  await ext.goto(`chrome-extension://${extension}/test-page.html`);
  const keys = ["omem.connections", "omem.connection.active", "omem.assistant.sites", "omem.cdpMode"];
  const before = await ext.evaluate(keys => chrome.storage.local.get(keys), keys);
  async function result(task: { taskId: string }): Promise<BrowserResult> {
    await until(() => fixture.results.has(task.taskId)).catch(async error => { throw new Error(String(error) + JSON.stringify({ hello: fixture.hellos.length, queued: fixture.queue, states: await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-bridge:state" })), results: [...fixture.results] })); });
    return fixture.results.get(task.taskId)!;
  }
  const step = (id: string, action: ActuatorStep["action"], extra: Partial<ActuatorStep> = {}): ActuatorStep => ({ id, description: id, action, ...extra });
  try {
    await ext.evaluate(async origin => { await chrome.storage.local.set({
      "omem.connections": [{ id: "bridge-e2e", name: "测试连接", url: origin, token: "om_bridge_fixture", kind: "local", createdAt: 1 }],
      "omem.connection.active": "bridge-e2e", "omem.assistant.sites": [], "omem.cdpMode": "off"
    }); }, fixture.origin);
    await page.goto(fixture.origin + "/page"); await page.locator("#text").waitFor();
    assert.equal(fixture.hellos.length, 0);
    await page.locator("#allow").click();
    await until(() => fixture.writes.length === 1).catch(async e => { throw new Error("manual: " + e + JSON.stringify(await page.evaluate(() => ({ errors: (window as any).errors, writes: (window as any).writes })))) }); assert.equal(fixture.judges.length, 0);
    await page.locator("#form button").click(); await page.waitForURL(fixture.origin + "/form");
    assert.equal(fixture.judges.length, 0);
    await page.goto(fixture.origin + "/page");
    await ext.evaluate(() => chrome.storage.local.set({ "omem.assistant.sites": ["127.0.0.1"] }));
    await until(() => fixture.hellos.length > 0).catch(async e => { throw new Error("hello: " + e + JSON.stringify(await ext.evaluate(() => chrome.runtime.sendMessage({type:"omem-bridge:state"})))) });
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)?.id, page.url());
    if (tabId === undefined) throw new Error("找不到任务页");
    const tabs = await result(fixture.task("tabs")); assert.equal(tabs.ok, true);
    const deniedSite = await result(fixture.task("read", tabId, { origin: "http://localhost" })); assert.equal(deniedSite.ok, false);
    const read = await result(fixture.task("read", tabId, { limit: 8, selectors: { title: "h1" } })); assert.equal(read.ok, true, JSON.stringify(read)); assert.equal(read.result?.nextStart, 8);
    const actions = await result(fixture.task("act", tabId, { steps: [
      step("fill", "fill", { locator: { role: "textbox", name: "订单号" }, value: "A123" }),
      step("show", "click", { locator: { role: "button", name: "显示详情" }, expect: { appears: { css: "#later" } } }),
      step("extract", "extract", { extract: { value: "#controlled-result", detail: "#later" } })
    ] }));
    assert.equal(actions.ok, true, JSON.stringify(actions));
    assert.deepEqual(actions.result?.steps, [{ id: "fill", ok: true }, { id: "show", ok: true }, { id: "extract", ok: true, data: { value: ["A123"], detail: ["详情已加载"] } }]);
    const ambiguous = await result(fixture.task("act", tabId, { steps: [step("ambiguous", "click", { locator: { role: "button", name: "重复" } })] }));
    assert.equal(ambiguous.result?.reason, "ambiguous"); assert.equal((ambiguous.result?.candidates as unknown[]).length, 2);
    const expectStarted = Date.now();
    const ambiguousExpect = await result(fixture.task("act", tabId, { steps: [
      step("before-expect", "extract", { extract: { text: "#text" } }),
      step("ambiguous-expect", "click", { locator: { css: "#show" }, expect: { appears: { role: "button", name: "重复" } }, timeoutMs: 15_000 }),
      step("after-expect", "fill", { locator: { css: "#controlled" }, value: "不应执行" })
    ] }));
    assert.ok(Date.now() - expectStarted < 5000, "歧义应立即停止，不等待 15 秒预期超时");
    assert.equal(ambiguousExpect.ok, false);
    assert.equal(ambiguousExpect.result?.reason, "ambiguous");
    assert.match(ambiguousExpect.error!, /多个元素/);
    assert.deepEqual(ambiguousExpect.result?.candidates, ambiguous.result?.candidates);
    assert.equal(ambiguousExpect.result?.stoppedAt, "ambiguous-expect");
    assert.deepEqual(ambiguousExpect.result?.steps, [{ id: "before-expect", ok: true, data: { text: ["订单列表"] } }]);
    assert.equal(await page.locator("#controlled").inputValue(), "A123");
    const failedExpect = await result(fixture.task("act", tabId, { steps: [step("expect", "click", { locator: { css: "#show" }, expect: { appears: { css: "#absent" } }, timeoutMs: 300 })] }));
    assert.equal(failedExpect.result?.reason, "timeout"); assert.ok(String(failedExpect.result?.text).includes("项目 A"));
    const opened = await result(fixture.task("act", tabId, { steps: [step("open", "open_tab", { tab: "new_background", value: fixture.origin + "/page" }), step("close", "close_tab")] }));
    assert.equal(opened.ok, true, JSON.stringify(opened));
    // 新标签页上的动作必须真的改变页面或交回数据，不能只报开页成功。
    const filledPagePromise = context.waitForEvent("page");
    const filled = await result(fixture.task("act", tabId, { steps: [
      step("new-fill", "fill", { tab: "new_background", locator: { css: "#controlled" }, value: "订单 A" }),
      step("read-filled", "extract", { extract: { value: "#controlled-result" } })
    ] }));
    const filledPage = await filledPagePromise;
    assert.equal(filled.ok, true, JSON.stringify(filled));
    assert.equal(await filledPage.locator("#controlled").inputValue(), "订单 A");
    assert.deepEqual(filled.result?.steps, [{ id: "new-fill", ok: true }, { id: "read-filled", ok: true, data: { value: ["订单 A"] } }]);
    assert.equal(await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)?.active, filledPage.url()), false);
    await filledPage.close();
    const extracted = await result(fixture.task("act", tabId, { steps: [
      step("new-extract", "extract", { tab: "new_background", extract: { title: "h1", text: "#text" } }),
      step("close-extracted", "close_tab")
    ] }));
    assert.equal(extracted.ok, true, JSON.stringify(extracted));
    assert.deepEqual(extracted.result?.steps, [{ id: "new-extract", ok: true, data: { title: ["项目 A"], text: ["订单列表"] } }, { id: "close-extracted", ok: true }]);
    const clicked = await result(fixture.task("act", tabId, { steps: [
      step("new-click", "click", { tab: "new_active", locator: { css: "#show" } }),
      step("read-clicked", "extract", { extract: { detail: "#later" } }),
      step("close-clicked", "close_tab")
    ] }));
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    assert.deepEqual(clicked.result?.steps, [{ id: "new-click", ok: true }, { id: "read-clicked", ok: true, data: { detail: ["详情已加载"] } }, { id: "close-clicked", ok: true }]);
    for (const mode of ["allow", "deny", "offline", "xhr"]) {
      const prior = fixture.writes.length;
      const task = fixture.task("act", tabId, { steps: [step(mode, "click", { locator: { css: "#" + mode } })] });
      const output = await result(task);
      assert.equal(output.ok, ["allow", "xhr"].includes(mode), JSON.stringify(output));
      assert.equal(fixture.writes.length, prior + (["allow", "xhr"].includes(mode) ? 1 : 0));
    }
    const pendingTask = fixture.task("act", tabId, { steps: [step("pending", "click", { locator: { css: "#pending" } })] });
    await until(() => fixture.asks.size > 0);
    const askId = [...fixture.asks.keys()][0]!;
    const answer = await ext.evaluate(askId => chrome.runtime.sendMessage({ type: "omem-bridge:answer", askId, approved: true, choice: 0 }), askId);
    assert.equal(answer.ok, true, JSON.stringify(answer)); assert.equal((await result(pendingTask)).ok, true);
    const prior = fixture.writes.length;
    const timedTask = fixture.task("act", tabId, { steps: [step("timeout", "click", { locator: { css: "#timeout" } })] });
    await fixture.waitApproval(timedTask.taskId);
    fixture.expireApproval(timedTask.taskId);
    const timed = await result(timedTask);
    assert.match(timed.error!, /审批已超时/);
    assert.equal(timed.ok, false); assert.equal(fixture.writes.length, prior);
    const fetched = await result(fixture.task("fetch", tabId, { path: "/write/allow", method: "POST", body: '{"value":3}', headers: { "content-type": "application/json" } }));
    assert.equal(fetched.ok, true, JSON.stringify(fetched)); assert.ok(String(fetched.result?.text).includes("[REDACTED]"));
    await extraBridgeScenarios(context, ext, page, fixture, tabId, result);
    await bridgeWriteScenarios(ext, page, fixture, tabId, result);
    await page.bringToFront();
    const screenshot = await result(fixture.task("read", tabId, { screenshot: true }));
    assert.equal(screenshot.ok, true, JSON.stringify(screenshot)); assert.match(String(screenshot.result?.screenshot), /^iVBOR/);
    await coexistBridgeScenario(ext, fixture, tabId, result);
    const temporaryFixture = await startBridgeFixture();
    try {
      const temporary = await result(fixture.task("fetch", undefined, { origin: temporaryFixture.origin, path: "/read" }));
      assert.equal(temporary.ok, true, JSON.stringify(temporary)); assert.match(String(temporary.result?.text), /7/);
      assert.equal(await ext.evaluate(async origin => (await chrome.tabs.query({})).some(t => t.url?.startsWith(origin)), temporaryFixture.origin), false);
    } finally { await temporaryFixture.close(); }
    return { hello: fixture.hellos.length, judgments: fixture.judges.length, writes: fixture.writes.length };
  } finally {
    await ext.evaluate(async ({ keys, before }) => { await chrome.storage.local.remove(keys); await chrome.storage.local.set(before); }, { keys, before }).catch(() => undefined);
    await page.close(); await ext.close(); await fixture.close();
  }
};
export const bridgeBrowserCommands = { runBridgeScenario };
