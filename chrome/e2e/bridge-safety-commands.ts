import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { startBridgeFixture } from "./bridge-fixture.ts";

async function until(check: () => boolean, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("等待发送保护用例超时");
    await new Promise(r => setTimeout(r, 25));
  }
}

/** 在真的页面钩子里获批，再撤销任务；必须检查网站的收件记录，不能只看任务失败。 */
const runBridgeDelayedWrite: BrowserCommand<["cancel" | "cdp" | "expire" | "complete", "fetch" | "xhr"], void> = async (ctx, mode, transport) => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture({ delayMs: 4000 });
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); const page = await context.newPage();
  await ext.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
  const keys = ["omem.connections", "omem.connection.active", "omem.assistant.sites", "omem.cdpMode"];
  const before = await ext.evaluate(keys => chrome.storage.local.get(keys), keys);
  try {
    await ext.evaluate(origin => chrome.storage.local.set({
      "omem.connections": [{ id: "bridge-safety", name: "测试连接", url: origin, token: "om_fixture", kind: "local", createdAt: 1 }],
      "omem.connection.active": "bridge-safety", "omem.assistant.sites": ["127.0.0.1"], "omem.cdpMode": "off",
    }), fixture.origin);
    await page.goto(fixture.origin);
    await until(() => fixture.hellos.length > 0).catch(async error => {
      throw new Error(`登记失败：${error} ${JSON.stringify(await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-bridge:state" })))}`);
    });
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)!.id!, page.url());
    for (const [op, extra] of [
      ["state", {}], ["change", { mutation: { kind: "sets", ids: ["bridge-mock"] } }],
      ["change", { mutation: { kind: "override", setId: "bridge-mock", id: "write", value: mode === "complete" ? "patched" : "real" } }],
    ] as const) {
      const reply = await ext.evaluate(m => chrome.runtime.sendMessage(m), { type: "omem-mock:command", tabId, op, ...extra });
      assert.equal(reply.ok, true, JSON.stringify(reply));
    }
    // 记录规则和许可事件的顺序，确认撤销发生在已经获准、尚在等透传的窗口。
    await page.evaluate(() => {
      (window as any).allowed = false;
      document.addEventListener("omem:gate-reply", e => { if (JSON.parse((e as CustomEvent).detail).ok) (window as any).allowed = true; });
    });
    if (transport === "xhr") await page.locator("#pending").evaluate(el => el.setAttribute("onclick", "xhr('pending')"));
    const task = fixture.task("act", tabId, { steps: [{ id: "save", description: "保存测试数据", action: "click", locator: { css: "#pending" } },
      ...(mode === "complete" ? [] : [{ id: "wait", description: "等待任务停止", action: "wait_for", locator: { css: "#never" }, timeoutMs: 15_000 }])] }, mode === "expire" ? 2800 : 20_000);
    await until(() => [...fixture.asks.values()].some(a => a.input.taskId === task.taskId)).catch(async error => {
      throw new Error(`审批失败：${error} ${JSON.stringify({ results: [...fixture.results], judges: fixture.judges, queue: fixture.queue,
        state: await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-bridge:state" })) })}`);
    });
    const askId = [...fixture.asks].find(([, a]) => a.input.taskId === task.taskId)![0];
    const reply = await ext.evaluate(askId => chrome.runtime.sendMessage({ type: "omem-bridge:answer", askId, approved: true, choice: 0 }), askId);
    assert.equal(reply.ok, true);
    await page.waitForFunction(() => (window as any).allowed);
    assert.equal(fixture.writes.length, 0);
    if (mode === "cancel") fixture.queue.push({ kind: "cancel", taskId: task.taskId, runId: task.runId });
    if (mode === "cdp") await ext.evaluate(() => chrome.storage.local.set({ "omem.cdpMode": "on" }));
    if (mode === "complete") {
      // 无额外步骤、无请求预期；任务必须等超过收尾窗口的真实保存完成。
      await page.waitForFunction(() => (window as any).writes.length > 0, undefined, { timeout: 7000 });
      assert.deepEqual(fixture.writes, ["/write/pending"]);
      assert.equal(fixture.writeResults[0]!.taskIds.includes(task.taskId), false, "任务结果必须晚于站点收件");
      assert.equal((await page.evaluate(() => (window as any).writes[0])).patched, true);
      await until(() => fixture.results.has(task.taskId));
      assert.equal(fixture.results.get(task.taskId)!.ok, true, JSON.stringify(fixture.results.get(task.taskId)));
      assert.deepEqual(fixture.results.get(task.taskId)!.result?.steps, [{ id: "save", ok: true }]);
      return;
    }
    await until(() => fixture.results.has(task.taskId));
    assert.equal(fixture.results.get(task.taskId)!.ok, false);
    await page.waitForFunction(() => (window as any).errors.length > 0, undefined, { timeout: 7000 });
    assert.equal(fixture.writes.length, 0, "已撤销的批准不能在延迟透传后写入网站");
  } finally {
    await ext.evaluate(async ({ keys, before }) => { await chrome.storage.local.remove(keys); await chrome.storage.local.set(before); }, { keys, before }).catch(() => undefined);
    await page.close(); await ext.close(); await fixture.close();
  }
};

export const bridgeSafetyCommands = { runBridgeDelayedWrite };
